// Patrones de ruta de las reglas: relativos a la raíz del repo o absolutos, con variables y globs.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { expandEnv } from '../system/env.ts';
import { isSameOrInside, normalizePath, samePath } from '../util/paths.ts';

const GLOB_CHARS = /[*?[{]/;

export function isGlob(pattern: string): boolean {
  return GLOB_CHARS.test(pattern);
}

/** Patrón absoluto con «\» como separador (los globs se conservan). */
export function resolvePattern(pattern: string, root: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const expanded = expandEnv(pattern.trim(), env);
  if (expanded === null) return null;
  const withBackslashes = expanded.replace(/\//g, '\\');
  const absolute = /^[A-Za-z]:\\/.test(withBackslashes) ? withBackslashes : `${normalizePath(root)}\\${withBackslashes.replace(/^\.\\/, '')}`;
  if (!isGlob(absolute)) return normalizePath(absolute);
  return absolute.replace(/\\+$/, '');
}

function toPosix(value: string): string {
  return value.replace(/\\/g, '/').toLowerCase();
}

/** Parte fija del patrón (hasta el primer segmento con glob). */
export function staticPrefix(pattern: string): string {
  const parts = pattern.split('\\');
  const index = parts.findIndex((part) => GLOB_CHARS.test(part));
  const fixed = index === -1 ? parts : parts.slice(0, index);
  return normalizePath(fixed.join('\\') || pattern);
}

export function matchesPattern(candidate: string, pattern: string): boolean {
  if (!isGlob(pattern)) return samePath(candidate, pattern);
  // «carpeta\**» incluye la carpeta misma (matchesGlob no la cuenta).
  if (pattern.endsWith('\\**') && !isGlob(pattern.slice(0, -3)) && samePath(candidate, pattern.slice(0, -3))) return true;
  return path.posix.matchesGlob(toPosix(normalizePath(candidate)), toPosix(pattern));
}

/**
 * Relación entre una ruta y un patrón:
 * - «inside»: la ruta coincide con el patrón o está dentro de algo que coincide.
 * - «contains»: borrar la ruta borraría algo que coincide (el patrón cae adentro).
 */
export function patternRelation(candidate: string, pattern: string): 'inside' | 'contains' | null {
  const normalized = normalizePath(candidate);
  let current = normalized;
  for (;;) {
    if (matchesPattern(current, pattern)) return 'inside';
    const parent = path.win32.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const prefix = staticPrefix(pattern);
  if (isSameOrInside(prefix, normalized) && prefix.length > normalized.length) return 'contains';
  return null;
}

/** Archivos que coinciden con un patrón absoluto, recorriendo desde su parte fija. */
export async function globFiles(pattern: string, limit = 10_000): Promise<string[]> {
  if (!isGlob(pattern)) {
    try {
      return (await fsp.lstat(pattern)).isFile() ? [normalizePath(pattern)] : [];
    } catch {
      return [];
    }
  }
  const base = staticPrefix(pattern);
  const result: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (result.length >= limit) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && matchesPattern(full, pattern)) result.push(normalizePath(full));
      if (result.length >= limit) return;
    }
  };
  await walk(base);
  return result.sort();
}
