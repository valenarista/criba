// criba diff: qué creció, apareció o desapareció entre dos fotos.
import type { Io } from '../cli/io.ts';
import { renderPairs, renderTable } from '../cli/table.ts';
import { compareSnapshots, type DiffResult } from '../diff/diff.ts';
import { formatBytes, formatDate, formatDelta, parseSize } from '../util/format.ts';
import { openStore, parse, parseId, requireSnapshot, UsageError } from './common.ts';

export const DIFF_HELP = `criba diff — compara dos fotos de la misma raíz (por defecto, las dos últimas completas)

  --from <n>       foto de partida
  --to <n>         foto de llegada
  --min <tamaño>   cambio mínimo para listar una carpeta (por defecto 100MiB)
  --limit <n>      máximo de filas (por defecto 30)
  --db <archivo>   base de datos alternativa`;

export function printDiff(diff: DiffResult, io: Io, limit: number): void {
  io.out(
    `Cambios de la foto #${diff.from.id} (${formatDate(diff.from.startedAt)}) a la #${diff.to.id} (${formatDate(diff.to.startedAt)}) en ${diff.to.root}`,
  );
  const pairs: Array<readonly [string, string]> = [['Escaneado', formatDelta(diff.totalDelta)]];
  if (diff.volumeFrom && diff.volumeTo) {
    pairs.unshift(['Usado en el volumen', formatDelta(diff.volumeTo.used - diff.volumeFrom.used)]);
    pairs.push(['Archivos de sistema', formatDelta(diff.volumeTo.systemFiles - diff.volumeFrom.systemFiles)]);
    pairs.push([
      'No explicado',
      `${formatDelta(diff.volumeTo.unexplained - diff.volumeFrom.unexplained)} (si crece: puntos de restauración, metadatos o zonas sin acceso)`,
    ]);
  }
  io.out(renderPairs(pairs));
  io.out('');
  if (diff.explained.length === 0) {
    io.out(`Ninguna carpeta cambió ${formatBytes(diff.minDelta)} o más.`);
  } else {
    io.out(`Dónde está el cambio (carpetas con ±${formatBytes(diff.minDelta)} o más que no explican sus subcarpetas)`);
    const rows = [...diff.explained.filter((c) => c.own > 0).slice(0, limit), ...diff.explained.filter((c) => c.own < 0).reverse().slice(0, Math.ceil(limit / 3))];
    io.out(
      renderTable(rows, [
        { header: 'Carpeta', value: (row) => row.path, flexible: true },
        { header: 'Propio', value: (row) => formatDelta(row.own), align: 'right' },
        { header: 'Total', value: (row) => formatDelta(row.delta), align: 'right' },
        { header: 'Ahora', value: (row) => (row.after === null ? '—' : formatBytes(row.after)), align: 'right' },
        {
          header: 'Estado',
          value: (row) =>
            row.status === 'nueva'
              ? `nueva (o antes < ${formatBytes(diff.from.minDirBytes)})`
              : row.status === 'desapareció'
                ? `desapareció (o < ${formatBytes(diff.to.minDirBytes)})`
                : row.status,
        },
      ]),
    );
  }
  if (diff.largeFiles.length > 0) {
    io.out('');
    io.out('Archivos grandes que cambiaron');
    io.out(
      renderTable(diff.largeFiles.slice(0, limit), [
        { header: 'Archivo', value: (row) => row.path, flexible: true },
        { header: 'Cambio', value: (row) => formatDelta(row.delta), align: 'right' },
        { header: 'Estado', value: (row) => row.status },
      ]),
    );
  }
}

export async function diffCommand(args: string[], io: Io): Promise<number> {
  const { values } = parse(args, {
    from: { type: 'string' },
    to: { type: 'string' },
    min: { type: 'string' },
    limit: { type: 'string' },
    db: { type: 'string' },
  });
  const store = openStore(values.db);
  try {
    const to = requireSnapshot(store, parseId(values.to, 'Foto'));
    const fromId = parseId(values.from, 'Foto');
    const from = fromId !== undefined ? requireSnapshot(store, fromId) : store.previousComplete(to);
    if (!from) throw new UsageError(`No hay una foto completa anterior de ${to.root} para comparar con la #${to.id}.`);
    if (from.root.toLowerCase() !== to.root.toLowerCase()) {
      throw new UsageError(`Las fotos #${from.id} (${from.root}) y #${to.id} (${to.root}) no tienen la misma raíz.`);
    }
    const minDelta = values.min ? parseSize(values.min) : 100 * 1024 ** 2;
    const limit = values.limit ? Number(values.limit) : 30;
    printDiff(compareSnapshots(store, from, to, minDelta), io, limit);
    return 0;
  } finally {
    store.close();
  }
}
