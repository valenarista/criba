// criba scan: toma una foto del disco en solo lectura.
import { printSnapshotSummary } from '../cli/describe.ts';
import type { Io } from '../cli/io.ts';
import { compareSnapshots } from '../diff/diff.ts';
import { DEFAULT_MIN_DIR_BYTES, DEFAULT_MIN_FILE_BYTES, takeSnapshot } from '../scan/snapshot.ts';
import { countOf, formatBytes, formatCount, formatDuration, parseSize } from '../util/format.ts';
import { truncateMiddle } from '../cli/table.ts';
import { openStore, parse, UsageError } from './common.ts';
import { printDiff } from './diff.ts';

export const SCAN_HELP = `criba scan [ruta] — toma una foto en solo lectura (por defecto C:\\)

  --min-dir <tamaño>   guardar carpetas desde este tamaño en disco (por defecto 1MiB)
  --min-file <tamaño>  guardar archivos desde este tamaño (por defecto 100MiB)
  --exclude <glob>     excluir rutas (repetible); sin «/» compara con el nombre
  --workers <n>        operaciones de directorio simultáneas (por defecto 32)
  --db <archivo>       base de datos alternativa`;

export async function scanCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    'min-dir': { type: 'string' },
    'min-file': { type: 'string' },
    exclude: { type: 'string', multiple: true },
    workers: { type: 'string' },
    db: { type: 'string' },
  });
  if (positionals.length > 1) throw new UsageError('Indicá una sola ruta para escanear.');
  const root = positionals[0] ?? 'C:\\';
  const workers = values.workers === undefined ? undefined : Number(values.workers);
  if (workers !== undefined && (!Number.isInteger(workers) || workers < 1 || workers > 256)) {
    throw new UsageError('--workers tiene que ser un entero entre 1 y 256.');
  }
  const minDirBytes = values['min-dir'] ? parseSize(values['min-dir']) : DEFAULT_MIN_DIR_BYTES;
  const minFileBytes = values['min-file'] ? parseSize(values['min-file']) : DEFAULT_MIN_FILE_BYTES;

  const store = openStore(values.db);
  const controller = new AbortController();
  const onSigint = (): void => {
    io.endProgress();
    io.err('Interrumpiendo: se guarda lo escaneado hasta ahora como foto interrumpida…');
    controller.abort();
  };
  process.once('SIGINT', onSigint);
  try {
    io.err(`Escaneando ${root} en solo lectura. Ctrl+C interrumpe.`);
    const { snapshot } = await takeSnapshot(store, {
      root,
      minDirBytes,
      minFileBytes,
      ...(workers !== undefined ? { workers } : {}),
      ...(values.exclude ? { exclude: values.exclude } : {}),
      signal: controller.signal,
      onProgress: (progress) =>
        io.progress(
          `${countOf(progress.files, 'archivo', 'archivos')} · ${formatBytes(progress.disk)} · ${formatDuration(progress.elapsedMs)} · ${truncateMiddle(progress.current, 70)}`,
        ),
    });
    io.endProgress();
    printSnapshotSummary(store, snapshot, io);

    if (snapshot.status === 'complete') {
      const previous = store.previousComplete(snapshot);
      if (previous) {
        io.out('');
        printDiff(compareSnapshots(store, previous, snapshot, 100 * 1024 ** 2), io, 10);
      } else {
        io.out('');
        io.out('Es la primera foto completa de esta raíz: la próxima se va a poder comparar con «criba diff».');
      }
    }
    return snapshot.status === 'complete' ? 0 : 1;
  } finally {
    process.removeListener('SIGINT', onSigint);
    store.close();
  }
}
