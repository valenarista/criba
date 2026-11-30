// criba handoff: un mensaje por repo para su agente. criba import: veredictos de vuelta.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { analyzeSnapshot } from '../classify/analyze.ts';
import type { Analysis, Candidate } from '../classify/types.ts';
import type { Io } from '../cli/io.ts';
import { renderTable } from '../cli/table.ts';
import { buildHandoffMessage, chooseAgent, newLote } from '../handoff/message.ts';
import { importVerdicts } from '../handoff/verdicts.ts';
import { SMALL_KEEP_BYTES } from '../report/model.ts';
import { dataDir, type Store } from '../store/db.ts';
import { countOf, formatDate } from '../util/format.ts';
import { openStore, parse, parseId, requireSnapshot, UsageError } from './common.ts';

const execFileAsync = promisify(execFile);

export const HANDOFF_HELP = `criba handoff — un mensaje por repositorio para el agente que trabaja en él

  --analysis <n>    análisis a usar (por defecto el último; si no hay, analiza la última foto)
  --group <texto>   solo los repos cuyo nombre o ruta contengan el texto
  --include-kept    sumar lo que Criba conserva (desde 50 MiB) para que el agente lo revise
  --out <carpeta>   dónde guardar los mensajes (por defecto %LOCALAPPDATA%\\criba\\handoff)
  --print           mostrar el mensaje (si hay un solo repo)
  --copy            copiar el mensaje al portapapeles (si hay un solo repo)
  --list            listar los lotes enviados y cuántos veredictos volvieron
  --db <archivo>    base de datos alternativa`;

export const IMPORT_HELP = `criba import [archivo] — importa los veredictos que respondió el agente

  Busca los bloques \`\`\`criba-veredicto en el texto. Sin archivo, lee de la entrada estándar.
  --clipboard       leer el texto del portapapeles
  --db <archivo>    base de datos alternativa`;

async function setClipboard(text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::InputEncoding = [Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())'],
      { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] },
    );
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Set-Clipboard terminó con código ${code}`))));
    child.stdin.end(text, 'utf8');
  });
}

async function readClipboard(): Promise<string> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw'],
    { windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
  );
  return stdout;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function loadAnalysis(store: Store, id: number | undefined, io: Io): Promise<Analysis> {
  if (id !== undefined) {
    const analysis = store.getAnalysis(id);
    if (!analysis) throw new UsageError(`No existe el análisis #${id}.`);
    return analysis;
  }
  const latest = store.latestAnalysis();
  if (latest) return latest;
  const snapshot = requireSnapshot(store, undefined);
  io.err(`No hay análisis guardados: analizando la foto #${snapshot.id} (solo lectura)…`);
  const analysis = await analyzeSnapshot(store, snapshot, { onStep: (text) => io.progress(`${text}…`) });
  io.endProgress();
  analysis.id = store.saveAnalysis(analysis);
  return analysis;
}

function listHandoffs(store: Store, io: Io): number {
  const handoffs = store.listHandoffs();
  if (handoffs.length === 0) {
    io.out('Todavía no se generó ningún mensaje. Empezá con: criba handoff');
    return 0;
  }
  io.out(
    renderTable(handoffs, [
      { header: 'Lote', value: (row) => row.lote },
      { header: 'Fecha', value: (row) => formatDate(row.createdAt) },
      { header: 'Repo', value: (row) => row.repoRoot ?? row.groupKey, flexible: true },
      { header: 'Agente', value: (row) => row.agent ?? '—' },
      { header: 'Ítems', value: (row) => String(row.items.length), align: 'right' },
      {
        header: 'Veredictos',
        value: (row) => {
          const verdicts = store.verdictsFor(row.lote);
          if (verdicts.length === 0) return 'pendientes';
          const count = (kind: string): number => verdicts.filter((verdict) => verdict.verdict === kind).length;
          return `${verdicts.length}/${row.items.length}: ${count('borrar')} borrar, ${count('conservar')} conservar, ${count('dudoso')} dudoso`;
        },
      },
    ]),
  );
  return 0;
}

export async function handoffCommand(args: string[], io: Io): Promise<number> {
  const { values } = parse(args, {
    analysis: { type: 'string' },
    group: { type: 'string' },
    'include-kept': { type: 'boolean' },
    out: { type: 'string' },
    print: { type: 'boolean' },
    copy: { type: 'boolean' },
    list: { type: 'boolean' },
    db: { type: 'string' },
  });
  const store = openStore(values.db);
  try {
    if (values.list) return listHandoffs(store, io);
    const analysis = await loadAnalysis(store, parseId(values.analysis, 'Análisis'), io);
    const snapshot = requireSnapshot(store, analysis.snapshotId);
    const needle = values.group?.toLowerCase();
    const groups = analysis.groups.filter(
      (group) =>
        group.kind === 'repo' &&
        (!needle || group.title.toLowerCase().includes(needle) || (group.root ?? '').toLowerCase().includes(needle)),
    );
    if (groups.length === 0) throw new UsageError(needle ? `Ningún repo coincide con «${values.group}».` : 'El análisis no tiene repositorios.');
    const outDir = values.out ? path.resolve(values.out) : path.join(dataDir(), 'handoff');
    const now = Date.now();
    const written: Array<{ title: string; agent: string; items: number; file: string; message: string }> = [];
    const skipped: string[] = [];
    for (const group of groups) {
      const candidates: Candidate[] = analysis.candidates.filter(
        (candidate) =>
          candidate.groupKey === group.key &&
          (candidate.action !== 'conservar' || (values['include-kept'] === true && candidate.disk >= SMALL_KEEP_BYTES)),
      );
      if (candidates.length === 0) {
        skipped.push(group.title);
        continue;
      }
      const agent = chooseAgent(group);
      const lote = newLote(group.title, now);
      const message = buildHandoffMessage({ lote, group, candidates, snapshot, analysisId: analysis.id ?? 0, agent, now });
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, `${lote}.md`);
      fs.writeFileSync(file, message, 'utf8');
      store.saveHandoff({
        lote,
        analysisId: analysis.id ?? 0,
        groupKey: group.key,
        repoRoot: group.root,
        agent: agent.agent,
        createdAt: now,
        file,
        items: candidates.map((candidate) => ({ id: candidate.id, path: candidate.path })),
      });
      written.push({ title: group.title, agent: agent.agent ?? 'sin detectar', items: candidates.length, file, message });
    }
    if (written.length === 0) {
      io.out(`Ningún repo tiene candidatos para revisar${values['include-kept'] ? '' : ' (probá con --include-kept para revisar también lo que se conserva)'}.`);
      return 0;
    }
    io.out(
      renderTable(written, [
        { header: 'Repo', value: (row) => row.title },
        { header: 'Agente', value: (row) => row.agent },
        { header: 'Ítems', value: (row) => String(row.items), align: 'right' },
        { header: 'Mensaje', value: (row) => row.file, flexible: true },
      ]),
    );
    if (skipped.length > 0) io.out(`  Sin candidatos para revisar: ${skipped.join(', ')}.`);
    const single = written.length === 1 ? written[0] : undefined;
    if (values.print) {
      if (!single) throw new UsageError('--print necesita un solo repo: filtrá con --group.');
      io.out('');
      io.out(single.message);
    }
    if (values.copy) {
      if (!single) throw new UsageError('--copy necesita un solo repo: filtrá con --group.');
      await setClipboard(single.message);
      io.out('  Mensaje copiado al portapapeles.');
    }
    io.out('');
    io.out('Pegá cada mensaje en la sesión del agente de ese repo. Cuando responda, guardá su respuesta y corré:');
    io.out('  criba import <archivo-con-la-respuesta>   (o: criba import --clipboard)');
    return 0;
  } finally {
    store.close();
  }
}

export async function importCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, { clipboard: { type: 'boolean' }, db: { type: 'string' } });
  if (positionals.length > 1) throw new UsageError('Indicá un solo archivo.');
  const file = positionals[0];
  let text: string;
  let source: string;
  if (values.clipboard) {
    text = await readClipboard();
    source = 'portapapeles';
  } else if (file && file !== '-') {
    if (!fs.existsSync(file)) throw new UsageError(`No existe el archivo ${file}.`);
    text = fs.readFileSync(file, 'utf8');
    source = path.resolve(file);
  } else {
    if (process.stdin.isTTY) throw new UsageError('Pasá un archivo, --clipboard, o el texto por la entrada estándar.');
    text = await readStdin();
    source = 'entrada estándar';
  }
  const store = openStore(values.db);
  try {
    const results = importVerdicts(text, store, source);
    if (results.length === 0) {
      io.err('No encontré ningún bloque ```criba-veredicto en el texto.');
      return 1;
    }
    let failed = false;
    for (const result of results) {
      io.out(`Bloque ${result.index}${result.lote ? ` · lote ${result.lote}` : ''}${result.repo ? ` · ${result.repo}` : ''}`);
      if (result.rejected) {
        failed = true;
        io.out('  No se importó nada de este bloque:');
      } else {
        io.out(
          renderTable(result.verdicts, [
            { header: 'Id', value: (row) => row.cid },
            { header: 'Veredicto', value: (row) => row.verdict },
            { header: 'Ruta', value: (row) => row.path, flexible: true },
            { header: 'Motivo', value: (row) => row.reason.slice(0, 80) },
          ]),
        );
      }
      for (const issue of result.issues) io.out(`  ${issue.level === 'error' ? '✖' : '⚠'} ${issue.text}`);
      io.out('');
    }
    const imported = results.reduce((sum, result) => sum + result.verdicts.length, 0);
    io.out(`${countOf(imported, 'veredicto importado', 'veredictos importados')}. Nada se borró: «criba delete» los muestra al pedir tu confirmación.`);
    return failed ? 1 : 0;
  } finally {
    store.close();
  }
}
