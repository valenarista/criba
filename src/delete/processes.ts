// Procesos que usan una ruta: los que corren desde adentro, los que la nombran en su línea de
// comandos y los que la regla pide cerrar. Sin administrador, Windows solo da la ruta y la línea
// de comandos de los procesos del usuario, que son los que importan. Criba nunca cierra procesos.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathKey } from '../util/paths.ts';

const execFileAsync = promisify(execFile);

export interface ProcessInfo {
  pid: number;
  name: string;
  path: string | null;
  commandLine: string | null;
}

export interface ProcessUse {
  pid: number;
  name: string;
  why: string;
  /** Es uno de los que la regla pide cerrar (no necesariamente usa la ruta). */
  byRule: boolean;
}

const LIST_SCRIPT =
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
  'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress';

/** Lista los procesos con PowerShell (unos 0,7 s). Si falla, lanza: sin la lista no se borra. */
export async function listProcesses(): Promise<ProcessInfo[]> {
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LIST_SCRIPT], {
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const parsed = JSON.parse(stdout.replace(/^﻿/, '').trim() || '[]') as unknown;
  const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    pid: Number(row.ProcessId),
    name: String(row.Name ?? ''),
    path: typeof row.ExecutablePath === 'string' ? row.ExecutablePath : null,
    commandLine: typeof row.CommandLine === 'string' ? row.CommandLine : null,
  }));
}

/** true si `text` nombra `target` como ruta completa (no como prefijo de otra carpeta). */
export function mentionsPath(text: string, target: string): boolean {
  const haystack = text.toLowerCase().replaceAll('/', '\\');
  const needle = pathKey(target);
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    const next = haystack.charAt(at + needle.length);
    if (next === '' || !/[\p{L}\p{N}_.\-$~]/u.test(next)) return true;
    from = at + 1;
  }
}

/** Procesos que usan `target` (carpeta o archivo). `ruleNames`: los que la regla pide cerrar. */
export function processesUsing(
  target: string,
  processes: readonly ProcessInfo[],
  ruleNames: readonly string[] = [],
  selfPid = process.pid,
): ProcessUse[] {
  const names = new Set(ruleNames.map((name) => name.toLowerCase()));
  const uses: ProcessUse[] = [];
  for (const item of processes) {
    if (item.pid === selfPid) continue;
    if (names.has(item.name.toLowerCase())) uses.push({ pid: item.pid, name: item.name, why: 'la regla pide cerrarlo antes', byRule: true });
    else if (item.path && mentionsPath(item.path, target)) uses.push({ pid: item.pid, name: item.name, why: 'corre desde adentro', byRule: false });
    else if (item.commandLine && mentionsPath(item.commandLine, target)) {
      uses.push({ pid: item.pid, name: item.name, why: 'la nombra en su línea de comandos', byRule: false });
    }
  }
  return uses;
}

export function describeUses(uses: readonly ProcessUse[]): string {
  const shown = uses.slice(0, 3).map((use) => `${use.name} (pid ${use.pid}, ${use.why})`);
  const more = uses.length > 3 ? ` y ${uses.length - 3} más` : '';
  return `${shown.join('; ')}${more}`;
}
