// Escáner de solo lectura. Recorre en profundidad con una pila compartida por varios
// trabajadores, sin seguir enlaces (symlinks ni junctions), y suma cada carpeta en su
// padre al terminar (post-orden), así la memoria depende de la profundidad y no del total.
import fsp from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import path from 'node:path';
import { childPath, normalizePath, pathKey } from '../util/paths.ts';
import {
  ALWAYS_STORE_FLAGS,
  DirFlag,
  FILE_MARKERS,
  type ScanErrorRecord,
  type ScanProgress,
  type ScanSink,
  type ScanTotals,
} from './types.ts';

export interface ScanOptions {
  root: string;
  /** Se guardan las carpetas que ocupan al menos esto en disco (las menores quedan sumadas en el padre). */
  minDirBytes: number;
  /** Se guardan los archivos que ocupan al menos esto. */
  minFileBytes: number;
  /** Operaciones de directorio simultáneas. */
  workers?: number;
  /** Patrones glob (sin distinguir mayúsculas). Sin «/» se comparan con el nombre; con «/», con la ruta completa. */
  exclude?: readonly string[];
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
  progressIntervalMs?: number;
  /**
   * Subcarpetas legibles de carpetas que no se pueden listar (clave: pathKey de la carpeta).
   * Ejemplo: los paquetes de C:\Program Files\WindowsApps que informa Get-AppxPackage.
   */
  knownChildren?: ReadonlyMap<string, readonly string[]>;
}

interface DirNode {
  path: string;
  depth: number;
  parent: DirNode | null;
  /** Hijos sin terminar + 1 mientras se lista la carpeta. */
  pending: number;
  logical: number;
  disk: number;
  freeable: number;
  files: number;
  dirs: number;
  hardlinked: number;
  newestMtime: number;
  maxPathLength: number;
  errors: number;
  flags: number;
}

const CLUSTER_FALLBACK = 4096;

function newNode(nodePath: string, parent: DirNode | null, flags = 0): DirNode {
  return {
    path: nodePath,
    depth: parent ? parent.depth + 1 : 0,
    parent,
    pending: 1,
    logical: 0,
    disk: 0,
    freeable: 0,
    files: 0,
    dirs: 0,
    hardlinked: 0,
    newestMtime: 0,
    maxPathLength: nodePath.length,
    errors: 0,
    flags,
  };
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code;
  return 'UNKNOWN';
}

function compileExcludes(patterns: readonly string[]): (fullPath: string, name: string) => boolean {
  const compiled = patterns.map((pattern) => {
    const normalized = pattern.replaceAll('\\', '/').toLowerCase();
    return { pattern: normalized, byName: !normalized.includes('/') };
  });
  if (compiled.length === 0) return () => false;
  return (fullPath, name) => {
    const lowerName = name.toLowerCase();
    const lowerPath = fullPath.replaceAll('\\', '/').toLowerCase();
    return compiled.some(({ pattern, byName }) =>
      byName ? path.posix.matchesGlob(lowerName, pattern) : path.posix.matchesGlob(lowerPath, pattern),
    );
  };
}

/** Lee «gitdir: …» de un archivo .git (worktree o submódulo). */
async function readGitFile(dir: string, file: string): Promise<string | null> {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(buffer.subarray(0, bytesRead).toString('utf8'));
    if (!match?.[1]) return null;
    return normalizePath(path.win32.resolve(dir, match[1]));
  } finally {
    await handle.close();
  }
}

export async function scanTree(options: ScanOptions, sink: ScanSink): Promise<ScanTotals> {
  const root = normalizePath(options.root);
  const workers = Math.max(1, options.workers ?? 32);
  const isExcluded = compileExcludes(options.exclude ?? []);
  const seenHardlinks = new Set<bigint>();
  const started = Date.now();
  const totals: ScanTotals = {
    logical: 0,
    disk: 0,
    freeable: 0,
    files: 0,
    dirs: 0,
    links: 0,
    errors: 0,
    hardlinked: 0,
    aborted: false,
  };
  let current = root;

  const reportError = (record: ScanErrorRecord, node: DirNode | null): void => {
    totals.errors++;
    if (node) node.errors++;
    sink.error(record);
  };

  const rootStat = await fsp.lstat(root);
  if (rootStat.isSymbolicLink()) throw new Error(`La raíz ${root} es un enlace; escaneá su destino directamente.`);
  if (!rootStat.isDirectory()) throw new Error(`La raíz ${root} no es una carpeta.`);

  const rootNode = newNode(root, null);
  const stack: DirNode[] = [rootNode];
  let active = 0;
  const idle: Array<() => void> = [];
  const wakeAll = (): void => {
    while (idle.length > 0) idle.pop()?.();
  };

  const finalize = (node: DirNode): void => {
    let target: DirNode | null = node;
    while (target && target.pending === 0) {
      const done: DirNode = target;
      const keep =
        done.depth <= 1 || done.disk >= options.minDirBytes || (done.flags & ALWAYS_STORE_FLAGS) !== 0;
      if (keep) {
        sink.dir({
          path: done.path,
          depth: done.depth,
          logical: done.logical,
          disk: done.disk,
          freeable: done.freeable,
          files: done.files,
          dirs: done.dirs,
          hardlinked: done.hardlinked,
          newestMtime: done.newestMtime > 0 ? Math.round(done.newestMtime) : null,
          maxPathLength: done.maxPathLength,
          errors: done.errors,
          flags: done.flags,
        });
      }
      const parent = done.parent;
      if (!parent) break;
      parent.logical += done.logical;
      parent.disk += done.disk;
      parent.freeable += done.freeable;
      parent.files += done.files;
      parent.dirs += done.dirs + 1;
      parent.hardlinked += done.hardlinked;
      parent.errors += done.errors;
      if (done.newestMtime > parent.newestMtime) parent.newestMtime = done.newestMtime;
      if (done.maxPathLength > parent.maxPathLength) parent.maxPathLength = done.maxPathLength;
      parent.pending--;
      target = parent;
    }
  };

  const addFile = async (node: DirNode, fullPath: string, stats: Stats): Promise<void> => {
    const logical = stats.size;
    const allocated =
      typeof stats.blocks === 'number' ? stats.blocks * 512 : Math.ceil(logical / CLUSTER_FALLBACK) * CLUSTER_FALLBACK;
    let disk = allocated;
    if (stats.nlink > 1) {
      // Enlace duro: el ino como número puede perder precisión; se relee como bigint.
      const precise = await fsp.lstat(fullPath, { bigint: true });
      if (seenHardlinks.has(precise.ino)) disk = 0;
      else seenHardlinks.add(precise.ino);
      node.hardlinked += allocated;
      totals.hardlinked += disk;
    } else {
      node.freeable += allocated;
      totals.freeable += allocated;
    }
    node.logical += logical;
    node.disk += disk;
    node.files++;
    totals.logical += logical;
    totals.disk += disk;
    totals.files++;
    if (stats.mtimeMs > node.newestMtime) node.newestMtime = stats.mtimeMs;
    if (fullPath.length > node.maxPathLength) node.maxPathLength = fullPath.length;
    if (allocated >= options.minFileBytes || logical >= options.minFileBytes) {
      sink.largeFile({ path: fullPath, logical, disk: allocated, mtime: Math.round(stats.mtimeMs), nlink: stats.nlink });
    }
  };

  const handleEntry = async (node: DirNode, entry: Dirent, children: DirNode[]): Promise<void> => {
    const fullPath = childPath(node.path, entry.name);
    if (isExcluded(fullPath, entry.name)) return;
    const lowerName = entry.name.toLowerCase();

    if (entry.isDirectory()) {
      if (lowerName === '.git') {
        node.flags |= DirFlag.GIT_DIR;
        sink.gitMarker({ path: node.path, kind: 'dir', gitdir: fullPath });
      }
      children.push(newNode(fullPath, node, lowerName === 'node_modules' ? DirFlag.NODE_MODULES : 0));
      return;
    }

    let stats: Stats;
    try {
      stats = await fsp.lstat(fullPath);
    } catch (error) {
      reportError({ path: fullPath, op: 'lstat', code: errorCode(error) }, node);
      return;
    }

    if (stats.isSymbolicLink()) {
      totals.links++;
      let target: string | null = null;
      try {
        target = await fsp.readlink(fullPath);
      } catch (error) {
        reportError({ path: fullPath, op: 'readlink', code: errorCode(error) }, node);
      }
      sink.link({ path: fullPath, target });
      if (fullPath.length > node.maxPathLength) node.maxPathLength = fullPath.length;
      return;
    }

    if (stats.isDirectory()) {
      // Punto de reanálisis que no es enlace (p. ej. carpeta de OneDrive): se recorre.
      children.push(newNode(fullPath, node, DirFlag.REPARSE));
      return;
    }

    if (!stats.isFile()) return;
    const marker = FILE_MARKERS[lowerName];
    if (marker !== undefined) node.flags |= marker;
    if (lowerName === '.git') {
      node.flags |= DirFlag.GIT_FILE;
      let gitdir: string | null = null;
      try {
        gitdir = await readGitFile(node.path, fullPath);
      } catch (error) {
        reportError({ path: fullPath, op: 'read', code: errorCode(error) }, node);
      }
      sink.gitMarker({ path: node.path, kind: 'file', gitdir });
    }
    await addFile(node, fullPath, stats);
  };

  const processDir = async (node: DirNode): Promise<void> => {
    current = node.path;
    const children: DirNode[] = [];
    let handle;
    try {
      handle = await fsp.opendir(node.path, { bufferSize: 128 });
    } catch (error) {
      node.flags |= DirFlag.INCOMPLETE;
      reportError({ path: node.path, op: 'opendir', code: errorCode(error) }, node);
      for (const known of options.knownChildren?.get(pathKey(node.path)) ?? []) {
        try {
          const stats = await fsp.lstat(known);
          if (stats.isDirectory() && !stats.isSymbolicLink()) children.push(newNode(normalizePath(known), node));
        } catch (childError) {
          reportError({ path: known, op: 'lstat', code: errorCode(childError) }, node);
        }
      }
    }
    if (handle) {
      try {
        for await (const entry of handle) {
          if (options.signal?.aborted) break;
          try {
            await handleEntry(node, entry, children);
          } catch (error) {
            // Un archivo problemático no corta el listado del resto de la carpeta.
            reportError({ path: childPath(node.path, entry.name), op: 'lstat', code: errorCode(error) }, node);
          }
        }
      } catch (error) {
        node.flags |= DirFlag.INCOMPLETE;
        reportError({ path: node.path, op: 'readdir', code: errorCode(error) }, node);
      }
    }
    totals.dirs += node.depth > 0 ? 1 : 0;
    node.pending += children.length;
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i] as DirNode);
    node.pending--;
    finalize(node);
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      if (options.signal?.aborted) {
        totals.aborted = true;
        wakeAll();
        return;
      }
      const node = stack.pop();
      if (!node) {
        if (active === 0) {
          wakeAll();
          return;
        }
        await new Promise<void>((resolve) => idle.push(resolve));
        continue;
      }
      active++;
      try {
        await processDir(node);
      } finally {
        active--;
        wakeAll();
      }
    }
  };

  const progressTimer = options.onProgress
    ? setInterval(() => {
        options.onProgress?.({
          files: totals.files,
          dirs: totals.dirs,
          disk: totals.disk,
          errors: totals.errors,
          current,
          elapsedMs: Date.now() - started,
        });
      }, options.progressIntervalMs ?? 1000)
    : null;
  progressTimer?.unref();

  try {
    await Promise.all(Array.from({ length: workers }, () => worker()));
  } finally {
    if (progressTimer) clearInterval(progressTimer);
  }
  if (options.signal?.aborted) totals.aborted = true;
  return totals;
}
