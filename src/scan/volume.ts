// Datos del volumen y de los archivos de sistema que no se pueden leer sin administrador.
import fsp from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { driveRoot } from '../util/paths.ts';

const execFileAsync = promisify(execFile);

export interface VolumeInfo {
  root: string;
  total: number;
  free: number;
  used: number;
}

export async function volumeInfo(anyPath: string): Promise<VolumeInfo> {
  const root = driveRoot(anyPath);
  const stats = await fsp.statfs(root);
  const total = stats.blocks * stats.bsize;
  const free = stats.bfree * stats.bsize;
  return { root, total, free, used: total - free };
}

export interface SystemFile {
  name: string;
  path: string;
  size: number;
}

const SYSTEM_FILE_NAMES = ['pagefile.sys', 'hiberfil.sys', 'swapfile.sys'] as const;
const SYSTEM_FILE_PATTERN = /\s(\d+)\s+(pagefile\.sys|hiberfil\.sys|swapfile\.sys)\s*$/i;

/** Extrae tamaños del listado de «dir /a /-c». No depende del idioma de Windows. */
export function parseDirListing(output: string, root: string): SystemFile[] {
  const files: SystemFile[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = SYSTEM_FILE_PATTERN.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const name = match[2].toLowerCase();
    files.push({ name, path: `${root}${name}`, size: Number(match[1]) });
  }
  return files;
}

/**
 * pagefile.sys, hiberfil.sys y swapfile.sys están abiertos por el sistema: lstat falla con EPERM,
 * pero «dir» lee el tamaño de la entrada del directorio sin abrir el archivo.
 */
export async function systemFiles(anyPath: string): Promise<SystemFile[]> {
  const root = driveRoot(anyPath);
  try {
    const { stdout } = await execFileAsync('cmd.exe', ['/d', '/c', 'dir', '/a', '/-c', root], {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    const found = parseDirListing(stdout, root);
    return SYSTEM_FILE_NAMES.flatMap((name) => found.filter((file) => file.name === name));
  } catch {
    return [];
  }
}
