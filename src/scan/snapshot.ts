// Toma una foto: escaneo + datos del volumen + archivos de sistema, todo guardado en la base.
import path from 'node:path';
import { SnapshotSink, type SnapshotRow, type Store } from '../store/db.ts';
import { appxInstallLocations } from '../system/appx.ts';
import { isDriveRoot, isSameOrInside, normalizePath, pathKey } from '../util/paths.ts';
import { scanTree } from './scanner.ts';
import type { ScanProgress, ScanTotals } from './types.ts';
import { systemFiles, volumeInfo } from './volume.ts';

export const DEFAULT_MIN_DIR_BYTES = 1024 ** 2;
export const DEFAULT_MIN_FILE_BYTES = 100 * 1024 ** 2;

export interface SnapshotOptions {
  root: string;
  minDirBytes?: number;
  minFileBytes?: number;
  workers?: number;
  exclude?: string[];
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
  /** Rutas legibles dentro de carpetas que no se pueden listar. Por defecto: paquetes de WindowsApps. */
  knownChildren?: string[];
}

export function windowsAppsDir(): string {
  return normalizePath(path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'WindowsApps'));
}

/** Agrupa rutas por su carpeta padre (clave: pathKey del padre). */
export function groupByParent(paths: readonly string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const item of paths) {
    const key = pathKey(path.win32.dirname(normalizePath(item)));
    map.set(key, [...(map.get(key) ?? []), normalizePath(item)]);
  }
  return map;
}

async function defaultKnownChildren(root: string): Promise<string[]> {
  const windowsApps = windowsAppsDir();
  if (!isSameOrInside(windowsApps, root)) return [];
  return (await appxInstallLocations()).filter((location) => isSameOrInside(location, windowsApps));
}

export interface SnapshotResult {
  snapshot: SnapshotRow;
  totals: ScanTotals;
}

export async function takeSnapshot(store: Store, options: SnapshotOptions): Promise<SnapshotResult> {
  const root = normalizePath(options.root);
  const minDirBytes = options.minDirBytes ?? DEFAULT_MIN_DIR_BYTES;
  const minFileBytes = options.minFileBytes ?? DEFAULT_MIN_FILE_BYTES;
  const id = store.beginSnapshot(root, minDirBytes, minFileBytes, {
    workers: options.workers ?? null,
    exclude: options.exclude ?? [],
  });
  const sink = new SnapshotSink(store, id);
  let totals: ScanTotals;
  try {
    const knownChildren = groupByParent(options.knownChildren ?? (await defaultKnownChildren(root)));
    totals = await scanTree(
      {
        root,
        minDirBytes,
        minFileBytes,
        knownChildren,
        ...(options.workers !== undefined ? { workers: options.workers } : {}),
        ...(options.exclude ? { exclude: options.exclude } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      },
      sink,
    );
    sink.flush();
  } catch (error) {
    sink.flush();
    store.finishSnapshot(id, {
      status: 'failed',
      volumeTotal: null,
      volumeFree: null,
      logical: 0,
      disk: 0,
      freeable: 0,
      hardlinked: 0,
      files: 0,
      dirs: 0,
      links: 0,
      errors: 0,
      system: null,
    });
    throw error;
  }

  const volume = await volumeInfo(root).catch(() => null);
  const isVolumeRoot = isDriveRoot(root);
  const files = isVolumeRoot ? await systemFiles(root) : [];
  store.finishSnapshot(id, {
    status: totals.aborted ? 'aborted' : 'complete',
    volumeTotal: volume?.total ?? null,
    volumeFree: volume?.free ?? null,
    logical: totals.logical,
    disk: totals.disk,
    freeable: totals.freeable,
    hardlinked: totals.hardlinked,
    files: totals.files,
    dirs: totals.dirs,
    links: totals.links,
    errors: totals.errors,
    system: { isVolumeRoot, systemFiles: files },
  });
  const snapshot = store.getSnapshot(id);
  if (!snapshot) throw new Error(`No se encontró la foto ${id} recién guardada.`);
  return { snapshot, totals };
}

export interface VolumeAccounting {
  used: number;
  scanned: number;
  systemFiles: number;
  /** Usado − escaneado − archivos de sistema: metadatos NTFS, puntos de restauración y carpetas sin acceso. */
  unexplained: number;
}

/** Solo tiene sentido para fotos de la raíz de una unidad. */
export function volumeAccounting(snapshot: SnapshotRow): VolumeAccounting | null {
  if (!snapshot.system?.isVolumeRoot || snapshot.volumeTotal === null || snapshot.volumeFree === null) return null;
  const used = snapshot.volumeTotal - snapshot.volumeFree;
  const systemBytes = snapshot.system.systemFiles.reduce((sum, file) => sum + file.size, 0);
  return { used, scanned: snapshot.disk, systemFiles: systemBytes, unexplained: used - snapshot.disk - systemBytes };
}
