// criba report: informe en HTML local y en Markdown.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeSnapshot } from '../classify/analyze.ts';
import type { Io } from '../cli/io.ts';
import { buildReportModel } from '../report/model.ts';
import { renderHtml } from '../report/html.ts';
import { renderMarkdown } from '../report/markdown.ts';
import { dataDir } from '../store/db.ts';
import { countOf, formatBytes } from '../util/format.ts';
import { openStore, parse, parseId, requireSnapshot, UsageError } from './common.ts';

export const REPORT_HELP = `criba report — informe en HTML y Markdown, agrupado por repositorio (solo lectura)

  --snapshot <n>    foto a informar (por defecto la última completa)
  --analysis <n>    usar un análisis ya guardado en vez de analizar de nuevo
  --out <carpeta>   dónde guardar los archivos (por defecto %LOCALAPPDATA%\\criba\\informes)
  --open            abrir el HTML en el navegador al terminar
  --db <archivo>    base de datos alternativa`;

function stamp(ms: number): string {
  const d = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export async function reportCommand(args: string[], io: Io): Promise<number> {
  const { values } = parse(args, {
    snapshot: { type: 'string' },
    analysis: { type: 'string' },
    out: { type: 'string' },
    open: { type: 'boolean' },
    db: { type: 'string' },
  });
  const store = openStore(values.db);
  try {
    const analysisId = parseId(values.analysis, 'Análisis');
    let analysis;
    let snapshot;
    if (analysisId !== undefined) {
      analysis = store.getAnalysis(analysisId);
      if (!analysis) throw new UsageError(`No existe el análisis #${analysisId}.`);
      snapshot = requireSnapshot(store, analysis.snapshotId);
    } else {
      snapshot = requireSnapshot(store, parseId(values.snapshot, 'Foto'));
      io.err(`Analizando la foto #${snapshot.id} de ${snapshot.root} (solo lectura)…`);
      analysis = await analyzeSnapshot(store, snapshot, { onStep: (text) => io.progress(`${text}…`) });
      io.endProgress();
      analysis.id = store.saveAnalysis(analysis);
    }
    const model = buildReportModel(store, snapshot, analysis);
    const outDir = values.out ? path.resolve(values.out) : path.join(dataDir(), 'informes');
    fs.mkdirSync(outDir, { recursive: true });
    const base = path.join(outDir, `informe-${stamp(model.generatedAt)}-foto${snapshot.id}`);
    fs.writeFileSync(`${base}.html`, renderHtml(model), 'utf8');
    fs.writeFileSync(`${base}.md`, renderMarkdown(model), 'utf8');
    io.out(`Informe de la foto #${snapshot.id} (análisis #${analysis.id}):`);
    io.out(`  Bajo riesgo para borrar: ${formatBytes(model.totals.lowRisk)} en ${countOf(model.totals.lowRiskCount, 'ítem', 'ítems')}`);
    io.out(`  Riesgo medio, para revisar: ${formatBytes(model.totals.medium)} en ${countOf(model.totals.mediumCount, 'ítem', 'ítems')}`);
    io.out(`  HTML:     ${base}.html`);
    io.out(`  Markdown: ${base}.md`);
    if (values.open) {
      spawn('cmd.exe', ['/d', '/c', 'start', '""', `${base}.html`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    return 0;
  } finally {
    store.close();
  }
}
