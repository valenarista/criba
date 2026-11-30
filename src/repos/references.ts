// Rutas absolutas que nombran los scripts y la configuración de un repo, el entorno y los
// archivos de configuración del usuario. Cada hallazgo es evidencia «archivo:línea».
// Los archivos de OneDrive que están solo en la nube no se leen (leerlos los descargaría).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { environmentVariables, expandEnv, pathsInValue } from '../system/env.ts';
import { normalizePath, pathKey } from '../util/paths.ts';

export type ReferenceKind = 'archivo' | 'variable' | 'config-usuario';

export interface Reference {
  /** Ruta absoluta nombrada, normalizada. */
  path: string;
  kind: ReferenceKind;
  /** Archivo donde aparece, o «variable NOMBRE (ámbito)». */
  source: string;
  line: number | null;
  excerpt: string;
}

export interface ReferenceScanStats {
  filesRead: number;
  skippedCloud: number;
  skippedLarge: number;
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.gradle',
  'build',
  'dist',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.parcel-cache',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.idea',
  '.vs',
  'bin',
  'obj',
  '.expo',
]);

const NAMES = new Set([
  'package.json',
  'setup.json',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'pnpm-workspace.yaml',
  'gradle.properties',
  'local.properties',
  'gradle-wrapper.properties',
  'makefile',
  'dockerfile',
  '.env',
  '.criba.yml',
]);

const EXTENSIONS = new Set([
  '.ps1', '.psm1', '.psd1', '.cmd', '.bat', '.sh', '.bash', '.py', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts',
  '.json', '.jsonc', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.properties', '.gradle', '.kts', '.xml',
  '.md', '.txt',
]);

const MAX_FILE_BYTES = 512 * 1024;
const MAX_LINE = 4000;

function interesting(name: string): boolean {
  const lower = name.toLowerCase();
  if (NAMES.has(lower) || lower.startsWith('.env.')) return true;
  return EXTENSIONS.has(path.extname(lower));
}

const QUOTED = /(["'`])((?:[A-Za-z]:|%[A-Za-z_]+%|\$env:[A-Za-z_]+|\$\{env:[A-Za-z_]+\}|\$HOME|\$\{HOME\}|~)[\\/][^"'`\r\n]*?)\1/g;
const BARE = /(?<![\w%$~])((?:[A-Za-z]:|%[A-Za-z_]+%|\$env:[A-Za-z_]+|\$\{env:[A-Za-z_]+\}|\$HOME|\$\{HOME\})[\\/][^\s"'`<>|*?,;()[\]{}]*)/g;

/** Limpia una ruta encontrada en texto: escapes de JSON, barras, puntuación final y variables. */
export function cleanReference(raw: string): string | null {
  let value = raw.replace(/\\\\/g, '\\').replace(/\//g, '\\');
  value = value.replace(/[.,:;)\]}>]+$/, '').replace(/\\+$/, '');
  if (/[*?]/.test(value)) value = value.slice(0, value.search(/[*?]/)).replace(/\\[^\\]*$/, '');
  const expanded = expandEnv(value);
  if (!expanded || !/^[A-Za-z]:\\./.test(expanded)) return null;
  return normalizePath(expanded);
}

export function extractPaths(line: string): string[] {
  const found = new Set<string>();
  const covered: Array<[number, number]> = [];
  for (const match of line.matchAll(QUOTED)) {
    const cleaned = cleanReference(match[2] ?? '');
    if (cleaned) found.add(cleaned);
    covered.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
  }
  for (const match of line.matchAll(BARE)) {
    const start = match.index ?? 0;
    if (covered.some(([from, to]) => start >= from && start < to)) continue;
    const cleaned = cleanReference(match[1] ?? '');
    if (cleaned) found.add(cleaned);
  }
  return [...found];
}

/** Un archivo con contenido pero sin bloques asignados está solo en la nube (OneDrive). */
export function isCloudOnly(stats: fs.Stats): boolean {
  return stats.size > 1024 && typeof stats.blocks === 'number' && stats.blocks === 0;
}

function referencesInText(text: string, source: string, kind: ReferenceKind, out: Reference[]): void {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    if (line.length > MAX_LINE || !/[A-Za-z]:[\\/]|%[A-Za-z_]+%|\$env:|\$\{env:|\$HOME|~[\\/]/.test(line)) continue;
    for (const found of extractPaths(line)) {
      out.push({ path: found, kind, source, line: index + 1, excerpt: line.trim().slice(0, 200) });
    }
  }
}

async function readTextFile(file: string, stats: ReferenceScanStats): Promise<string | null> {
  let info: fs.Stats;
  try {
    info = await fsp.lstat(file);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  if (info.size > MAX_FILE_BYTES) {
    stats.skippedLarge++;
    return null;
  }
  if (isCloudOnly(info)) {
    stats.skippedCloud++;
    return null;
  }
  try {
    const buffer = await fsp.readFile(file);
    if (buffer.subarray(0, 4096).includes(0)) return null;
    stats.filesRead++;
    return buffer.toString('utf8');
  } catch {
    return null;
  }
}

export interface RepoReferenceOptions {
  /** Otras raíces de repos dentro de este (worktrees anidados): se buscan por separado. */
  skipRoots?: readonly string[];
  maxDepth?: number;
  maxFiles?: number;
}

export async function repoReferences(
  root: string,
  options: RepoReferenceOptions = {},
): Promise<{ references: Reference[]; stats: ReferenceScanStats }> {
  const references: Reference[] = [];
  const stats: ReferenceScanStats = { filesRead: 0, skippedCloud: 0, skippedLarge: 0 };
  const skip = new Set((options.skipRoots ?? []).map((item) => pathKey(item)));
  const maxDepth = options.maxDepth ?? 6;
  const maxFiles = options.maxFiles ?? 4000;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (stats.filesRead >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= maxDepth || SKIP_DIRS.has(entry.name.toLowerCase()) || skip.has(pathKey(full))) continue;
        await walk(full, depth + 1);
      } else if (interesting(entry.name)) {
        const text = await readTextFile(full, stats);
        if (text !== null) referencesInText(text, normalizePath(full), 'archivo', references);
        if (stats.filesRead >= maxFiles) return;
      }
    }
  };
  await walk(normalizePath(root), 0);
  return { references, stats };
}

export async function environmentReferences(): Promise<Reference[]> {
  const references: Reference[] = [];
  const seen = new Set<string>();
  for (const variable of await environmentVariables()) {
    for (const found of pathsInValue(variable.value)) {
      const cleaned = cleanReference(found);
      if (!cleaned) continue;
      const key = `${variable.name.toLowerCase()}|${pathKey(cleaned)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      references.push({
        path: cleaned,
        kind: 'variable',
        source: `variable ${variable.name} (${variable.scope})`,
        line: null,
        excerpt: `${variable.name}=${found}`,
      });
    }
  }
  return references;
}

/** Archivos de configuración del usuario que suelen nombrar herramientas (JDK, Gradle, cachés). */
export function userConfigFiles(home = os.homedir()): string[] {
  const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
  return [
    path.join(home, '.gradle', 'gradle.properties'),
    path.join(home, '.npmrc'),
    path.join(home, '.yarnrc'),
    path.join(home, '.yarnrc.yml'),
    path.join(home, '.condarc'),
    path.join(home, '.wslconfig'),
    path.join(home, '.gitconfig'),
    path.join(home, '.m2', 'settings.xml'),
    path.join(home, '.codex', 'config.toml'),
    path.join(home, '.claude', 'settings.json'),
    path.join(appData, 'pip', 'pip.ini'),
    path.join(appData, 'npm', 'etc', 'npmrc'),
  ];
}

export async function userConfigReferences(files = userConfigFiles()): Promise<Reference[]> {
  const references: Reference[] = [];
  const stats: ReferenceScanStats = { filesRead: 0, skippedCloud: 0, skippedLarge: 0 };
  for (const file of files) {
    const text = await readTextFile(file, stats);
    if (text !== null) referencesInText(text, normalizePath(file), 'config-usuario', references);
  }
  return references;
}
