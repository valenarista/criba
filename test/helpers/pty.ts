// Pseudo-TTY real en Windows (ConPTY vía kernel32.dll) sin dependencias externas.
// Permite probar `criba delete` de punta a punta con `process.stdin.isTTY === true` incluso
// cuando el runner de tests o CI redirigen la entrada y la salida estándar.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PseudoTtyStep {
  /** Texto literal que tiene que aparecer en la salida (sin secuencias ANSI) antes de responder. */
  waitFor: string;
  /** Entrada que se escribe en la pseudo-TTY (por ejemplo `"s\r"` o `"\r"`). */
  send: string;
}

export interface PseudoTtyOptions {
  file: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  steps: PseudoTtyStep[];
  timeoutMs?: number;
}

export interface PseudoTtyResult {
  code: number;
  /** Salida limpia sin secuencias VT/ANSI. */
  output: string;
  /** Salida cruda emitida por ConPTY. */
  raw: string;
  matchedSteps: number;
}

/** Comilla un argumento según las reglas de CommandLineToArgvW en Windows. */
function quoteWinArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += '\\'.repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  return `${out}${'\\'.repeat(backslashes * 2)}"`;
}

const CONPTY_SCRIPT = String.raw`
param([string]$ConfigPath)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$cfg = [System.IO.File]::ReadAllText($ConfigPath, $utf8) | ConvertFrom-Json

$csharp = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public sealed class CribaConPtyResult {
  public int Code;
  public string Raw;
  public string Output;
  public int MatchedSteps;
}

public static class CribaConPty {
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const int STARTF_USESTDHANDLES = 0x00000100;
  static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = new IntPtr(0x00020016);
  static readonly Regex CursorRight = new Regex(@"\x1b\[(\d*)C", RegexOptions.Compiled);
  static readonly Regex CursorPos = new Regex(@"\x1b\[\d+;\d+H", RegexOptions.Compiled);
  static readonly Regex VtStrip = new Regex(@"\x1b(\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|[@-Z\\-_])", RegexOptions.Compiled);

  [StructLayout(LayoutKind.Sequential)]
  struct COORD { public short X; public short Y; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public int dwProcessId, dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void ClosePseudoConsole(IntPtr hPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  static string CleanVt(string text) {
    string s = CursorRight.Replace(text, m => {
      int n = m.Groups[1].Value.Length == 0 ? 1 : int.Parse(m.Groups[1].Value);
      return new string(' ', Math.Min(n, 120));
    });
    s = CursorPos.Replace(s, "\n");
    return VtStrip.Replace(s, "");
  }

  public static CribaConPtyResult Run(string cmdLine, string cwd, string[] prompts, string[] replies, int timeoutMs) {
    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf<SECURITY_ATTRIBUTES>(), bInheritHandle = false };
    SafeFileHandle inRead, inWrite, outRead, outWrite;
    if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) throw new Exception("CreatePipe in: " + Marshal.GetLastWin32Error());
    if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) throw new Exception("CreatePipe out: " + Marshal.GetLastWin32Error());

    IntPtr hPC;
    int hr = CreatePseudoConsole(new COORD { X = 140, Y = 50 }, inRead, outWrite, 0, out hPC);
    if (hr != 0) throw new Exception("CreatePseudoConsole hr=" + hr);
    inRead.Dispose();
    outWrite.Dispose();

    IntPtr attrSize = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
    IntPtr attrList = Marshal.AllocHGlobal(attrSize);
    if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize)) throw new Exception("InitializeProcThreadAttributeList");
    if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) {
      throw new Exception("UpdateProcThreadAttribute");
    }

    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf<STARTUPINFOEX>();
    // Con handles nulos + PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, Windows asigna los de ConPTY
    // en vez de heredar los pipes redirigidos del proceso padre.
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.lpAttributeList = attrList;

    PROCESS_INFORMATION pi;
    bool ok = CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, cwd, ref si, out pi);
    DeleteProcThreadAttributeList(attrList);
    Marshal.FreeHGlobal(attrList);
    if (!ok) {
      ClosePseudoConsole(hPC);
      inWrite.Dispose();
      outRead.Dispose();
      throw new Exception("CreateProcessW: " + Marshal.GetLastWin32Error());
    }

    var raw = new StringBuilder();
    int step = 0;
    int scanPos = 0;
    var writer = new FileStream(inWrite, FileAccess.Write);
    var reader = new FileStream(outRead, FileAccess.Read);
    var decoder = Encoding.UTF8.GetDecoder();

    var readThread = new Thread(() => {
      byte[] buf = new byte[4096];
      char[] chars = new char[4096];
      try {
        int n;
        while ((n = reader.Read(buf, 0, buf.Length)) > 0) {
          int count = decoder.GetChars(buf, 0, n, chars, 0, false);
          raw.Append(chars, 0, count);
          if (step < prompts.Length) {
            string clean = CleanVt(raw.ToString());
            while (step < prompts.Length) {
              int at = clean.IndexOf(prompts[step], scanPos, StringComparison.Ordinal);
              if (at < 0) break;
              scanPos = at + prompts[step].Length;
              Thread.Sleep(60);
              byte[] bytes = Encoding.UTF8.GetBytes(replies[step]);
              writer.Write(bytes, 0, bytes.Length);
              writer.Flush();
              step++;
            }
          }
        }
      } catch {}
    });
    readThread.IsBackground = true;
    readThread.Start();

    uint wait = WaitForSingleObject(pi.hProcess, (uint)timeoutMs);
    if (wait != 0) TerminateProcess(pi.hProcess, 124);
    uint exitCode = 124;
    GetExitCodeProcess(pi.hProcess, out exitCode);

    ClosePseudoConsole(hPC);
    try { writer.Dispose(); } catch {}
    readThread.Join(3000);
    try { reader.Dispose(); } catch {}
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);

    string rawText = raw.ToString();
    return new CribaConPtyResult {
      Code = unchecked((int)exitCode),
      Raw = rawText,
      Output = CleanVt(rawText),
      MatchedSteps = step,
    };
  }
}
'@

Add-Type -TypeDefinition $csharp -Language CSharp
$prompts = [string[]]@($cfg.prompts)
$replies = [string[]]@($cfg.replies)
$res = [CribaConPty]::Run([string]$cfg.commandLine, [string]$cfg.cwd, $prompts, $replies, [int]$cfg.timeoutMs)
$json = @{ code = $res.Code; raw = $res.Raw; output = $res.Output; matchedSteps = $res.MatchedSteps } | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText([string]$cfg.outputFile, $json, $utf8)
`;

/** Ejecuta un comando dentro de una pseudo-TTY de Windows (ConPTY) y responde a sus prompts. */
export async function runInPseudoTty(options: PseudoTtyOptions): Promise<PseudoTtyResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'criba-pty-'));
  const scriptFile = path.join(dir, 'conpty.ps1');
  const configFile = path.join(dir, 'config.json');
  const outputFile = path.join(dir, 'result.json');
  const commandLine = [options.file, ...options.args].map(quoteWinArg).join(' ');
  const timeoutMs = options.timeoutMs ?? 30_000;
  try {
    fs.writeFileSync(scriptFile, CONPTY_SCRIPT, 'utf8');
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        commandLine,
        cwd: options.cwd,
        prompts: options.steps.map((step) => step.waitFor),
        replies: options.steps.map((step) => step.send),
        timeoutMs,
        outputFile,
      }),
      'utf8',
    );
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, configFile],
      {
        cwd: options.cwd,
        env: options.env ?? process.env,
        windowsHide: true,
        timeout: timeoutMs + 15_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    return JSON.parse(fs.readFileSync(outputFile, 'utf8')) as PseudoTtyResult;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
