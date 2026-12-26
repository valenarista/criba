// criba delete: borra con aprobación ítem por ítem lo que el análisis propone borrar.
import readline from 'node:readline/promises';
import { analyzeSnapshot } from '../classify/analyze.ts';
import type { Io } from '../cli/io.ts';
import { renderTable } from '../cli/table.ts';
import { journalFile, readJournal } from '../delete/journal.ts';
import { runDeleteSession, type Prompt } from '../delete/session.ts';
import { ago } from '../delete/verify.ts';
import { dataDir, type SnapshotRow } from '../store/db.ts';
import { formatBytes, formatDate } from '../util/format.ts';
import { openStore, parse, parseId, requireSnapshot, UsageError } from './common.ts';

export const DELETE_HELP = `criba delete [ids…] — borra con tu aprobación, ítem por ítem, lo que el análisis propone borrar

  ids               solo esos candidatos (los ids del informe, de criba analyze o de --plan)
  --group <texto>   solo los repos cuyo nombre o ruta contengan el texto
  --risk <nivel>    solo «bajo» o solo «medio»
  --plan            comprobar todo y mostrar qué pasaría, sin reservar ni borrar nada
  --diario          mostrar lo último que se borró (--limit <n>, por defecto 20)
  --snapshot <n>    foto a usar (por defecto la última completa; tiene que tener menos de 24 h)
  --db <archivo>    base de datos alternativa

Analiza de nuevo, comprueba cada ruta justo antes (enlaces, procesos, sesiones, git, hashes) y
pregunta por cada una. Solo corre en una terminal interactiva y no hay opción para saltear la
confirmación. Lo que se conserva (riesgo alto) nunca se ofrece. Usa el comando oficial cuando
existe y, si no, fs.rm (nunca robocopy). Anota todo en %LOCALAPPDATA%\\criba\\diario.jsonl.`;

export const MAX_SNAPSHOT_AGE_MS = 24 * 3_600_000;

export const NOT_INTERACTIVE = [
  'criba delete pide confirmación ítem por ítem y solo corre en una terminal interactiva.',
  'Desde un agente o un script usá «criba delete --plan»: comprueba todo sin borrar y muestra el',
  'comando para que lo corra una persona.',
].join('\n');

/** Mensaje si la foto es demasiado vieja para borrar con sus datos, o null. */
export function freshnessError(snapshot: SnapshotRow, now = Date.now()): string | null {
  const at = snapshot.finishedAt ?? snapshot.startedAt;
  if (now - at <= MAX_SNAPSHOT_AGE_MS) return null;
  return `La foto #${snapshot.id} es de ${formatDate(at)} (${ago(now, at)}). Para borrar hacen falta datos de menos de 24 h: los tamaños y las junctions que apuntan a cada carpeta salen de la foto. Corré: criba scan ${snapshot.root}`;
}

function printJournal(io: Io, dir: string, limit: number): void {
  const entries = readJournal(dir);
  if (entries.length === 0) {
    io.out(`Todavía no hay nada en el diario (${journalFile(dir)}).`);
    return;
  }
  const shown = entries.slice(-limit);
  io.out(`Diario: ${journalFile(dir)} (${shown.length} de ${entries.length}, el último abajo)`);
  io.out(
    renderTable(shown, [
      { header: 'Fecha', value: (entry) => formatDate(Date.parse(entry.at)) },
      { header: 'Resultado', value: (entry) => entry.result },
      { header: 'Liberado', value: (entry) => (entry.freeBefore !== null && entry.freeAfter !== null ? formatBytes(entry.freeAfter - entry.freeBefore) : '—'), align: 'right' },
      { header: 'Método', value: (entry) => entry.method },
      { header: 'Ruta', value: (entry) => entry.path, flexible: true },
      { header: 'Detalle', value: (entry) => (entry.details[0] ?? '').slice(0, 60) },
    ]),
  );
}

/**
 * Pregunta en la terminal. La interfaz se abre solo mientras se espera la respuesta: así, durante
 * el análisis y el borrado, Ctrl+C corta como siempre. En la pregunta, Ctrl+C o el fin de la
 * entrada cuentan como «q».
 */
export const consolePrompt: Prompt = async (question) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  rl.on('SIGINT', () => controller.abort());
  rl.on('close', () => controller.abort());
  try {
    return await rl.question(question, { signal: controller.signal });
  } catch {
    return null;
  } finally {
    rl.close();
  }
};

export async function deleteCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, {
    group: { type: 'string' },
    risk: { type: 'string' },
    plan: { type: 'boolean' },
    diario: { type: 'boolean' },
    limit: { type: 'string' },
    snapshot: { type: 'string' },
    db: { type: 'string' },
  });
  if (values.diario) {
    printJournal(io, dataDir(), parseId(values.limit, 'Cantidad') ?? 20);
    return 0;
  }
  const plan = values.plan ?? false;
  if (!plan && process.stdin.isTTY !== true) {
    io.err(NOT_INTERACTIVE);
    return 2;
  }
  const risk = values.risk;
  if (risk !== undefined && risk !== 'bajo' && risk !== 'medio') {
    throw new UsageError(`--risk acepta «bajo» o «medio»: lo de riesgo alto se conserva y nunca se borra.`);
  }
  const ids = positionals.map((id) => id.trim()).filter(Boolean);
  for (const id of ids) if (!/^c[0-9a-f]{8}$/i.test(id)) throw new UsageError(`Id inválido: «${id}». Los ids son como c5f1fbcce.`);

  const store = openStore(values.db);
  try {
    const snapshot = requireSnapshot(store, parseId(values.snapshot, 'Foto'));
    const stale = freshnessError(snapshot);
    if (stale) throw new UsageError(stale);
    io.err(`Analizando de nuevo la foto #${snapshot.id} para comprobar todo en el momento (solo lectura)…`);
    const analysis = await analyzeSnapshot(store, snapshot, { onStep: (text) => io.progress(`${text}…`) });
    io.endProgress();
    analysis.id = store.saveAnalysis(analysis);
    for (const warning of analysis.warnings) io.out(`⚠ ${warning}`);
    await runDeleteSession({
      store,
      snapshot,
      analysis,
      io,
      dataDir: dataDir(),
      plan,
      ids,
      ...(values.group !== undefined ? { group: values.group } : {}),
      ...(risk !== undefined ? { risk } : {}),
      ...(plan ? {} : { prompt: consolePrompt }),
    });
    return 0;
  } finally {
    store.close();
  }
}
