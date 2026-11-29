// Paquetes de la Microsoft Store: Windows no deja listar C:\Program Files\WindowsApps sin
// administrador, pero cada carpeta de paquete del usuario actual sí se puede leer.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizePath } from '../util/paths.ts';

const execFileAsync = promisify(execFile);

export async function appxInstallLocations(): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-AppxPackage | ForEach-Object { $_.InstallLocation }',
      ],
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 60_000 },
    );
    return [
      ...new Set(
        stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => /^[A-Za-z]:\\/.test(line))
          .map((line) => normalizePath(line)),
      ),
    ];
  } catch {
    return [];
  }
}
