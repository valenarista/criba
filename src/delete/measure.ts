// Mediciones en el momento, en solo lectura: el subárbol de un candidato (tamaño, archivo más
// reciente, enlaces de adentro y carpetas que no se pueden listar) y los enlaces que apuntan a él.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { scanTree } from '../scan/scanner.ts';
import type { DirRecord, LinkRecord, ScanSink } from '../scan/types.ts';
import type { LinkRow } from '../store/db.ts';
import { childPath, isSameOrInside, normalizePath, pathKey } from '../util/paths.ts';

export interface Measured {
  disk: number;
  /** Lo que se libera: sin los archivos con enlaces duros. */
  freeable: number;
  hardlinked: number;
  files: number;
  newestMtime: number | null;
  maxPathLength: number;
  /** Enlaces de adentro (junctions y symlinks), con su destino. */
  links: LinkRecord[];
  /** Carpetas que no se pudieron listar. */
  unreadable: string[];
}

/** Re-escaneo del subárbol con el mismo escáner de las fotos (no sigue enlaces). */
export async function measureDir(target: string): Promise<Measured> {
  let root: DirRecord | null = null;
  const links: LinkRecord[] = [];
  const unreadable: string[] = [];
  const sink: ScanSink = {
    dir: (record) => {
      if (record.depth === 0) root = record;
    },
    largeFile: () => {},
    link: (record) => links.push(record),
    gitMarker: () => {},
    error: (record) => {
      if (record.op === 'opendir' || record.op === 'readdir') unreadable.push(record.path);
    },
  };
  await scanTree(
    { root: target, minDirBytes: Number.MAX_SAFE_INTEGER, minFileBytes: Number.MAX_SAFE_INTEGER, workers: 8 },
    sink,
  );
  const record = root as DirRecord | null;
  return {
    disk: record?.disk ?? 0,
    freeable: record?.freeable ?? 0,
    hardlinked: record?.hardlinked ?? 0,
    files: record?.files ?? 0,
    newestMtime: record?.newestMtime ?? null,
    maxPathLength: record?.maxPathLength ?? target.length,
    links,
    unreadable,
  };
}

export function measureFile(target: string): Measured {
  const stats = fs.lstatSync(target);
  const disk = typeof stats.blocks === 'number' ? stats.blocks * 512 : stats.size;
  return {
    disk,
    freeable: stats.nlink > 1 ? 0 : disk,
    hardlinked: stats.nlink > 1 ? disk : 0,
    files: 1,
    newestMtime: stats.mtimeMs,
    maxPathLength: target.length,
    links: [],
    unreadable: [],
  };
}

/** Enlaces de adentro, recorriendo sin seguirlos (más liviano que medir: no hace lstat de archivos). */
export async function findLinks(root: string): Promise<LinkRecord[]> {
  const found: LinkRecord[] = [];
  const visit = async (dir: string): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = childPath(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
        continue;
      }
      if (!entry.isSymbolicLink()) continue;
      // En Windows, Dirent marca como enlace cualquier punto de reanálisis (también OneDrive).
      const stats = await fsp.lstat(full);
      if (stats.isSymbolicLink()) found.push({ path: full, target: await fsp.readlink(full).catch(() => null) });
      else if (stats.isDirectory()) await visit(full);
    }
  };
  await visit(root);
  return found;
}

export interface ResolvedLink {
  path: string;
  target: string | null;
}

export function resolveLink(link: LinkRow | LinkRecord): ResolvedLink {
  return {
    path: link.path,
    target: link.target ? normalizePath(path.win32.resolve(path.win32.dirname(link.path), link.target)) : null,
  };
}

/** Enlaces en la raíz de cada carpeta (los node_modules compartidos entre worktrees están ahí). */
export function rootLinks(roots: readonly string[]): ResolvedLink[] {
  const found: ResolvedLink[] = [];
  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isSymbolicLink()) continue;
      const full = childPath(root, entry.name);
      try {
        if (fs.lstatSync(full).isSymbolicLink()) found.push(resolveLink({ path: full, target: fs.readlinkSync(full) }));
      } catch {
        // desapareció o sin permiso
      }
    }
  }
  return found;
}

/** Enlaces de afuera que, releídos ahora, siguen apuntando adentro de `target`. */
export function inboundLinks(target: string, candidates: readonly ResolvedLink[]): ResolvedLink[] {
  const seen = new Set<string>();
  const result: ResolvedLink[] = [];
  for (const link of candidates) {
    if (!link.target || !isSameOrInside(link.target, target) || isSameOrInside(link.path, target)) continue;
    const key = pathKey(link.path);
    if (seen.has(key)) continue;
    seen.add(key);
    // Se relee: el de la foto pudo haberse quitado o apuntar a otro lado.
    try {
      if (!fs.lstatSync(link.path).isSymbolicLink()) continue;
      const now = resolveLink({ path: link.path, target: fs.readlinkSync(link.path) });
      if (now.target && isSameOrInside(now.target, target)) result.push(now);
    } catch {
      // ya no existe
    }
  }
  return result;
}

/** Quita un enlace sin tocar su destino (verificado en el diseño: unlink sobre una junction). */
export function removeLink(link: string): void {
  try {
    fs.unlinkSync(link);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EISDIR') fs.rmdirSync(link);
    else throw error;
  }
}
