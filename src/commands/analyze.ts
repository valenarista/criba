// criba analyze: agrupa por repositorio y clasifica candidatos sobre la última foto.
import { analyzeSnapshot, totalFreeable } from '../classify/analyze.ts';
import type { Analysis, Candidate, GroupSummary, Reason } from '../classify/types.ts';
import type { Io } from '../cli/io.ts';
import { renderTable } from '../cli/table.ts';
import { countOf, formatBytes, formatCount, formatDate, formatDuration } from '../util/format.ts';
import { openStore, parse, parseId, requireSnapshot } from './common.ts';

export const ANALYZE_HELP = `criba analyze — agrupa por repositorio y clasifica qué se puede recuperar (solo lectura)

  --snapshot <n>   foto a analizar (por defecto la última completa)
  --group <texto>  mostrar solo los grupos cuyo nombre o ruta contengan el texto
  --all            mostrar también lo que se conserva por ser chico
  --db <archivo>   base de datos alternativa`;

const REASON_PRIORITY: Record<Reason['kind'], number> = { protección: 0, condición: 1, riesgo: 2, info: 3 };

export function mainReason(candidate: Candidate): string {
  const sorted = [...candidate.reasons].sort((a, b) => REASON_PRIORITY[a.kind] - REASON_PRIORITY[b.kind]);
  return sorted[0]?.text ?? candidate.note ?? '';
}

export function describeAgents(group: GroupSummary): string {
  const names = [group.agents.claude ? 'Claude Code' : null, group.agents.codex ? 'Codex' : null].filter(Boolean);
  return names.length > 0 ? names.join(' y ') : 'ninguno detectado';
}

function printGroup(group: GroupSummary, candidates: Candidate[], io: Io, all: boolean): void {
  const shown = all ? candidates : candidates.filter((candidate) => candidate.action !== 'conservar' || candidate.disk >= 50 * 1024 ** 2);
  const recoverable = totalFreeable(candidates.filter((candidate) => candidate.action !== 'conservar'));
  io.out('');
  io.out(`■ ${group.title}${group.root ? ` — ${group.root}` : ''}`);
  if (group.kind === 'repo') {
    const worktrees = group.members.filter((member) => member.kind === 'worktree').length;
    io.out(
      `  Worktrees: ${worktrees} · Agentes: ${describeAgents(group)} · .criba.yml: ${group.rulesFile ? 'sí' : 'no'} · Recuperable: ${formatBytes(recoverable)}`,
    );
    for (const error of group.rulesErrors) io.out(`  ⚠ ${error}`);
  } else {
    io.out(`  Recuperable: ${formatBytes(recoverable)}`);
  }
  if (shown.length === 0) {
    io.out('  Sin candidatos.');
    return;
  }
  io.out(
    renderTable(shown, [
      { header: 'Ruta', value: (row) => row.path, flexible: true },
      { header: 'Liberable', value: (row) => formatBytes(row.freeable), align: 'right' },
      { header: 'Últ. mod.', value: (row) => formatDate(row.newestMtime).slice(0, 10) },
      { header: 'Qué es', value: (row) => row.what },
      { header: 'Riesgo', value: (row) => row.risk },
      { header: 'Acción', value: (row) => row.action },
      { header: 'Motivo', value: (row) => mainReason(row).slice(0, 70) },
    ]),
  );
  const hidden = candidates.length - shown.length;
  if (hidden > 0) io.out(`  (${hidden} más que se conservan y miden menos de 50 MiB: --all para verlos)`);
}

export function printAnalysis(analysis: Analysis, io: Io, filter: string | undefined, all: boolean): void {
  io.out(
    `Análisis #${analysis.id ?? '—'} de la foto #${analysis.snapshotId} (${analysis.root}) · ${analysis.stats.repos} repos y worktrees · ${countOf(analysis.stats.references, 'referencia', 'referencias')} en ${countOf(analysis.stats.filesRead, 'archivo', 'archivos')} · ${formatDuration(analysis.stats.durationMs)}`,
  );
  for (const warning of analysis.warnings) io.out(`⚠ ${warning}`);
  const needle = filter?.toLowerCase();
  for (const group of analysis.groups) {
    if (needle && !group.title.toLowerCase().includes(needle) && !(group.root ?? '').toLowerCase().includes(needle)) continue;
    const candidates = analysis.candidates.filter((candidate) => candidate.groupKey === group.key);
    if (candidates.length === 0 && group.kind === 'repo' && !needle) continue;
    printGroup(group, candidates, io, all);
  }
  const low = analysis.candidates.filter((candidate) => candidate.risk === 'bajo' && candidate.action === 'borrar');
  const medium = analysis.candidates.filter((candidate) => candidate.risk === 'medio' && candidate.action !== 'conservar');
  io.out('');
  io.out(`Bajo riesgo para borrar: ${formatBytes(totalFreeable(low))} en ${countOf(low.length, 'candidato', 'candidatos')}.`);
  io.out(`Riesgo medio (revisar antes): ${formatBytes(totalFreeable(medium))} en ${countOf(medium.length, 'candidato', 'candidatos')}.`);
}

export async function analyzeCommand(args: string[], io: Io): Promise<number> {
  const { values } = parse(args, {
    snapshot: { type: 'string' },
    group: { type: 'string' },
    all: { type: 'boolean' },
    db: { type: 'string' },
  });
  const store = openStore(values.db);
  try {
    const snapshot = requireSnapshot(store, parseId(values.snapshot, 'Foto'));
    io.err(`Analizando la foto #${snapshot.id} de ${snapshot.root} (solo lectura)…`);
    const analysis = await analyzeSnapshot(store, snapshot, { onStep: (text) => io.progress(`${text}…`) });
    io.endProgress();
    analysis.id = store.saveAnalysis(analysis);
    printAnalysis(analysis, io, values.group, values.all ?? false);
    return 0;
  } finally {
    store.close();
  }
}
