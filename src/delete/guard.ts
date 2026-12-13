// Guarda final: rutas que criba delete nunca borra, aunque una regla o un .criba.yml las
// proponga. Bloquea la ruta misma y cualquier cosa que la contenga.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Analysis } from '../classify/types.ts';
import { isDriveRoot, isSameOrInside, normalizePath, pathKey } from '../util/paths.ts';

export interface ProtectedPath {
  path: string;
  label: string;
}

export const INSTALL_DIR = normalizePath(fileURLToPath(new URL('../..', import.meta.url)));

export function protectedPaths(options: {
  env: NodeJS.ProcessEnv;
  home: string;
  dataDir: string;
  analysis: Analysis;
}): ProtectedPath[] {
  const { env, home } = options;
  const list: ProtectedPath[] = [];
  const add = (value: string | undefined, label: string): void => {
    if (value) list.push({ path: normalizePath(value), label });
  };
  add(home, 'tu perfil');
  add(path.win32.dirname(home), 'la carpeta de usuarios');
  for (const name of ['AppData', 'AppData\\Local', 'AppData\\LocalLow', 'AppData\\Roaming']) add(path.win32.join(home, name), name);
  for (const name of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'Escritorio', 'Documentos', 'Descargas']) {
    add(path.win32.join(home, name), name);
  }
  add(env.APPDATA, 'AppData\\Roaming');
  add(env.LOCALAPPDATA, 'AppData\\Local');
  add(env.TEMP, 'la carpeta Temp');
  add(env.TMP, 'la carpeta Temp');
  add(env.OneDrive, 'OneDrive');
  add(env.OneDriveConsumer, 'OneDrive');
  add(env.OneDriveCommercial, 'OneDrive');
  add(env.ProgramFiles, 'Program Files');
  add(env['ProgramFiles(x86)'], 'Program Files (x86)');
  add(env.ProgramData, 'ProgramData');
  add(env.SystemRoot, 'Windows');
  add(env.PUBLIC, 'la carpeta pública');
  add(options.dataDir, 'los datos de Criba');
  add(INSTALL_DIR, 'la instalación de Criba');
  for (const group of options.analysis.groups) {
    for (const member of group.members) {
      add(member.root, member.kind === 'main' ? `el repo ${group.title}` : `un ${member.kind === 'worktree' ? 'worktree' : 'submódulo'} de ${group.title}`);
    }
  }
  return list;
}

/**
 * Motivo por el que `target` no se puede borrar, o null. `self` es la ruta que el candidato tiene
 * permitido ser (un worktree integrado es la raíz de un repo, pero es lo que se quita).
 */
export function guardReason(target: string, protectedList: readonly ProtectedPath[], self: string | null = null): string | null {
  if (isDriveRoot(target)) return 'Es la raíz de un disco.';
  const selfKey = self ? pathKey(self) : null;
  for (const item of protectedList) {
    if (selfKey && pathKey(item.path) === selfKey) continue;
    if (pathKey(item.path) === pathKey(target)) return `Es ${item.label} (${item.path}).`;
    if (isSameOrInside(item.path, target)) return `Contiene ${item.label} (${item.path}).`;
  }
  return null;
}
