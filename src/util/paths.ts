// Rutas de Windows: normalización, comparación sin distinguir mayúsculas y componentes.
import path from 'node:path';

const NAMESPACE_PREFIX = /^\\\\\?\\(?!UNC\\)/;

/** Ruta absoluta, letra de unidad en mayúscula, sin prefijo \\?\ ni barra final (salvo en la raíz). */
export function normalizePath(input: string): string {
  let result = path.win32.resolve(input.replace(NAMESPACE_PREFIX, ''));
  if (/^[a-z]:/.test(result)) result = result.charAt(0).toUpperCase() + result.slice(1);
  if (result.length > 3 && result.endsWith('\\')) result = result.replace(/\\+$/, '');
  return result;
}

/** Clave de comparación: NTFS no distingue mayúsculas. */
export function pathKey(input: string): string {
  return normalizePath(input).toLowerCase();
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/** true si `child` es `parent` o está dentro de él. */
export function isSameOrInside(child: string, parent: string): boolean {
  const c = pathKey(child);
  const p = pathKey(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith('\\') ? p : `${p}\\`);
}

/** «C:\Users\ana» → ["C:", "Users", "ana"]; «C:\» → ["C:"]. */
export function splitComponents(input: string): string[] {
  const normalized = normalizePath(input);
  const parts = normalized.split('\\').filter((part) => part.length > 0);
  return parts;
}

/** Inversa de splitComponents. */
export function joinComponents(parts: readonly string[]): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return `${parts[0]}\\`;
  return parts.join('\\');
}

export function childPath(parent: string, name: string): string {
  return parent.endsWith('\\') ? `${parent}${name}` : `${parent}\\${name}`;
}

export function isDriveRoot(input: string): boolean {
  return /^[A-Za-z]:\\?$/.test(normalizePath(input));
}

export function driveRoot(input: string): string {
  return `${normalizePath(input).slice(0, 2)}\\`;
}
