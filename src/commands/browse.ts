// criba snapshots, criba top y criba errors: consultar las fotos guardadas.
import { describeFlags, snapshotTitle, STATUS_LABELS } from '../cli/describe.ts';
import type { Io } from '../cli/io.ts';
import { renderTable } from '../cli/table.ts';
import { countOf, formatBytes, formatCount, formatDate, formatDuration } from '../util/format.ts';
import { isSameOrInside, normalizePath } from '../util/paths.ts';
import { openStore, parse, parseId, requireSnapshot, UsageError } from './common.ts';

export const SNAPSHOTS_HELP = `criba snapshots — lista las fotos guardadas

  --db <archivo>   base de datos alternativa`;

export const TOP_HELP = `criba top [ruta] — carpetas y archivos más grandes dentro de una ruta

  --snapshot <n>   foto a consultar (por defecto la última completa)
  --limit <n>      máximo de filas (por defecto 25)
  --db <archivo>   base de datos alternativa`;

export const ERRORS_HELP = `criba errors [n] — rutas que no se pudieron leer en una foto

  --limit <n>      máximo de rutas (por defecto 40)
  --db <archivo>   base de datos alternativa`;

export async function snapshotsCommand(args: string[], io: Io): Promise<number> {
  const { values } = parse(args, { db: { type: 'string' } });
  const store = openStore(values.db);
  try {
    const snapshots = store.listSnapshots();
    if (snapshots.length === 0) {
      io.out('Todavía no hay fotos. Empezá con: criba scan C:\\');
      return 0;
    }
    io.out(
      renderTable(snapshots, [
        { header: '#', value: (row) => String(row.id), align: 'right' },
        { header: 'Fecha', value: (row) => formatDate(row.startedAt) },
        { header: 'Raíz', value: (row) => row.root, flexible: true },
        { header: 'Estado', value: (row) => STATUS_LABELS[row.status] },
        {
          header: 'Duración',
          value: (row) => (row.finishedAt ? formatDuration(row.finishedAt - row.startedAt) : '—'),
          align: 'right',
        },
        { header: 'En disco', value: (row) => formatBytes(row.disk), align: 'right' },
        { header: 'Archivos', value: (row) => formatCount(row.files), align: 'right' },
        { header: 'Libre', value: (row) => (row.volumeFree === null ? '—' : formatBytes(row.volumeFree)), align: 'right' },
        { header: 'Sin acceso', value: (row) => formatCount(row.errors), align: 'right' },
      ]),
    );
    io.out(`\nBase de datos: ${store.file}`);
    return 0;
  } finally {
    store.close();
  }
}

export async function topCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    snapshot: { type: 'string' },
    limit: { type: 'string' },
    db: { type: 'string' },
  });
  const store = openStore(values.db);
  try {
    const snapshot = requireSnapshot(store, parseId(values.snapshot, 'Foto'));
    const target = normalizePath(positionals[0] ?? snapshot.root);
    if (!isSameOrInside(target, snapshot.root)) {
      throw new UsageError(`${target} no está dentro de la raíz de la foto #${snapshot.id} (${snapshot.root}).`);
    }
    const limit = values.limit ? Number(values.limit) : 25;
    const self = store.dirStat(snapshot.id, target);
    io.out(snapshotTitle(snapshot));
    if (!self) {
      io.out(`${target} no está en la foto: no existía o mide menos de ${formatBytes(snapshot.minDirBytes)}.`);
      return 0;
    }
    io.out(
      `${target}: ${formatBytes(self.disk)} en disco · ${formatBytes(self.freeable)} liberable · ${countOf(self.files, 'archivo', 'archivos')} · más reciente ${formatDate(self.newestMtime)}`,
    );
    const children = store.childDirs(snapshot.id, self.pathId, limit);
    const listed = children.reduce((sum, row) => sum + row.disk, 0);
    if (children.length > 0) {
      io.out('');
      io.out(
        renderTable(children, [
          { header: 'Carpeta', value: (row) => row.path, flexible: true },
          { header: 'En disco', value: (row) => formatBytes(row.disk), align: 'right' },
          { header: 'Liberable', value: (row) => formatBytes(row.freeable), align: 'right' },
          { header: 'Archivos', value: (row) => formatCount(row.files), align: 'right' },
          { header: 'Más reciente', value: (row) => formatDate(row.newestMtime) },
          { header: 'Marcas', value: (row) => describeFlags(row.flags) },
        ]),
      );
    }
    const rest = self.disk - listed;
    if (rest > 0) io.out(`  (${formatBytes(rest)} en archivos sueltos y carpetas menores de ${formatBytes(snapshot.minDirBytes)})`);
    const files = store
      .largeFiles(snapshot.id, 100_000)
      .filter((file) => isSameOrInside(file.path, target))
      .slice(0, limit);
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
    return 0;
  } finally {
    store.close();
  }
}

export async function errorsCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, { limit: { type: 'string' }, db: { type: 'string' } });
  const store = openStore(values.db);
  try {
    const snapshot = requireSnapshot(store, parseId(positionals[0], 'Foto'));
    const limit = values.limit ? Number(values.limit) : 40;
    const errors = store.errors(snapshot.id, 1_000_000);
    io.out(snapshotTitle(snapshot));
    if (errors.length === 0) {
      io.out('No hubo rutas sin acceso.');
      return 0;
    }
    const byCode = new Map<string, number>();
    for (const error of errors) byCode.set(`${error.op} ${error.code}`, (byCode.get(`${error.op} ${error.code}`) ?? 0) + 1);
    io.out('');
    io.out(
      renderTable([...byCode.entries()].sort((a, b) => b[1] - a[1]), [
        { header: 'Operación y código', value: ([key]) => key },
        { header: 'Rutas', value: ([, count]) => formatCount(count), align: 'right' },
      ]),
    );
    io.out('');
    io.out(
      renderTable(errors.slice(0, limit), [
        { header: 'Ruta', value: (row) => row.path, flexible: true },
        { header: 'Operación', value: (row) => row.op },
        { header: 'Código', value: (row) => row.code },
      ]),
    );
    if (errors.length > limit) io.out(`  … y ${formatCount(errors.length - limit)} más (--limit para ver más).`);
    return 0;
  } finally {
    store.close();
  }
}
