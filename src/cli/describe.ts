// Textos compartidos por los comandos: estados, marcadores y resumen de una foto.
import { DirFlag } from '../scan/types.ts';
import { volumeAccounting } from '../scan/snapshot.ts';
import type { SnapshotRow, SnapshotStatus, Store } from '../store/db.ts';
import { countOf, formatBytes, formatCount, formatDate, formatDuration } from '../util/format.ts';
import type { Io } from './io.ts';
import { renderPairs, renderTable } from './table.ts';

export const STATUS_LABELS: Record<SnapshotStatus, string> = {
  running: 'en curso o cortada',
  complete: 'completa',
  aborted: 'interrumpida',
  failed: 'falló',
};

const FLAG_LABELS: ReadonlyArray<readonly [number, string]> = [
  [DirFlag.GIT_DIR, 'repo git'],
  [DirFlag.GIT_FILE, 'worktree o submódulo'],
  [DirFlag.NODE_MODULES, 'node_modules'],
  [DirFlag.PYVENV_CFG, 'entorno virtual'],
  [DirFlag.CRIBA_YML, '.criba.yml'],
  [DirFlag.REPARSE, 'OneDrive u otro punto de reanálisis'],
  [DirFlag.INCOMPLETE, 'sin acceso completo'],
];

export function describeFlags(flags: number): string {
  return FLAG_LABELS.filter(([flag]) => (flags & flag) !== 0)
    .map(([, label]) => label)
    .join(', ');
}

export function snapshotTitle(snapshot: SnapshotRow): string {
  return `Foto #${snapshot.id} de ${snapshot.root} · ${formatDate(snapshot.startedAt)} · ${STATUS_LABELS[snapshot.status]}`;
}

export function printSnapshotSummary(store: Store, snapshot: SnapshotRow, io: Io, topLimit = 15, fileLimit = 10): void {
  const duration = snapshot.finishedAt ? formatDuration(snapshot.finishedAt - snapshot.startedAt) : '—';
  io.out(`${snapshotTitle(snapshot)} · ${duration}`);
  io.out('');
  const pairs: Array<readonly [string, string]> = [];
  if (snapshot.volumeTotal !== null && snapshot.volumeFree !== null) {
    pairs.push([
      'Volumen',
      `${formatBytes(snapshot.volumeTotal)} en total · ${formatBytes(snapshot.volumeTotal - snapshot.volumeFree)} usados · ${formatBytes(snapshot.volumeFree)} libres`,
    ]);
  }
  pairs.push([
    'Escaneado',
    `${formatBytes(snapshot.disk)} en disco (${formatBytes(snapshot.logical)} lógicos) · ${countOf(snapshot.files, 'archivo', 'archivos')} · ${countOf(snapshot.dirs, 'carpeta', 'carpetas')}`,
  ]);
  pairs.push(['Enlaces duros', `${formatBytes(snapshot.hardlinked)} en disco, contados una sola vez y fuera de «liberable»`]);
  pairs.push(['Enlaces', `${formatCount(snapshot.links)} symlinks y junctions registrados con su destino, sin seguirlos`]);
  pairs.push(['Sin acceso', `${snapshot.errors === 1 ? '1 ruta no se pudo leer' : `${formatCount(snapshot.errors)} rutas no se pudieron leer`} (detalle: criba errors ${snapshot.id})`]);
  const accounting = volumeAccounting(snapshot);
  if (snapshot.system?.systemFiles.length) {
    pairs.push([
      'Archivos de sistema',
      snapshot.system.systemFiles.map((file) => `${file.name} ${formatBytes(file.size)}`).join(' · '),
    ]);
  }
  if (accounting) {
    pairs.push([
      'Espacio no explicado',
      `${formatBytes(accounting.unexplained)} (metadatos de NTFS, puntos de restauración y carpetas sin acceso)`,
    ]);
  }
  io.out(renderPairs(pairs));

  const top = store.childDirs(snapshot.id, snapshot.rootPathId, topLimit);
  if (top.length > 0) {
    io.out('');
    io.out(`Carpetas más grandes en ${snapshot.root}`);
    io.out(
      renderTable(top, [
        { header: 'Carpeta', value: (row) => row.path, flexible: true },
        { header: 'En disco', value: (row) => formatBytes(row.disk), align: 'right' },
        { header: 'Liberable', value: (row) => formatBytes(row.freeable), align: 'right' },
        { header: 'Archivos', value: (row) => formatCount(row.files), align: 'right' },
        { header: 'Más reciente', value: (row) => formatDate(row.newestMtime) },
        { header: 'Marcas', value: (row) => describeFlags(row.flags) },
      ]),
    );
  }

  const files = store.largeFiles(snapshot.id, fileLimit);
  if (files.length > 0) {
    io.out('');
    io.out(`Archivos grandes (≥ ${formatBytes(snapshot.minFileBytes)})`);
    io.out(
      renderTable(files, [
        { header: 'Archivo', value: (row) => row.path, flexible: true },
        { header: 'En disco', value: (row) => formatBytes(row.disk), align: 'right' },
        { header: 'Modificado', value: (row) => formatDate(row.mtime) },
      ]),
    );
  }
}
