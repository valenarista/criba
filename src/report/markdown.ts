// Informe en Markdown, con el mismo contenido que el HTML.
import type { Candidate } from '../classify/types.ts';
import { countOf, formatBytes, formatDate, formatDelta } from '../util/format.ts';
import { SMALL_KEEP_BYTES, sortedReasons, type ReportGroup, type ReportModel } from './model.ts';

/** Celda de tabla: sin saltos de línea ni «|». */
export function cell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

function code(value: string): string {
  const fence = value.includes('`') ? '``' : '`';
  return `${fence}${value}${fence}`;
}

function sizeOf(candidate: Candidate): string {
  if (candidate.action === 'conservar') return `${formatBytes(candidate.disk)} (se conserva)`;
  if (candidate.disk !== candidate.freeable) return `${formatBytes(candidate.freeable)} (en disco ${formatBytes(candidate.disk)})`;
  return formatBytes(candidate.freeable);
}

function row(candidate: Candidate): string {
  const scope = candidate.scope === 'old-entries' ? ' (solo las entradas viejas)' : candidate.scope === 'file' ? ' (archivo)' : '';
  const what = [candidate.what, candidate.command ? `comando: ${code(candidate.command)}` : null, candidate.note].filter(Boolean).join('. ');
  const reason = sortedReasons(candidate)[0]?.text ?? '—';
  return `| ${cell(code(candidate.path) + scope)} | ${cell(sizeOf(candidate))} | ${cell(formatDate(candidate.newestMtime))} | ${cell(what)} | ${cell(candidate.regenerates)} | ${candidate.risk} | ${cell(candidate.copyOrEvidence ?? '—')} | ${candidate.action} | ${cell(reason)} |`;
}

function group(model: ReportGroup): string[] {
  const summary = model.summary;
  const lines: string[] = [`## ${summary.title}`, ''];
  if (summary.root) lines.push(`Raíz: ${code(summary.root)}  `);
  if (summary.kind === 'repo') {
    const agents = [summary.agents.claude ? 'Claude Code' : null, summary.agents.codex ? 'Codex' : null].filter(Boolean).join(' y ');
    const worktrees = summary.members.filter((member) => member.kind !== 'main').length;
    lines.push(`Agentes: ${agents || 'ninguno detectado'} · worktrees: ${worktrees} · .criba.yml: ${summary.rulesFile ? 'sí' : 'no'}  `);
    for (const error of summary.rulesErrors) lines.push(`⚠ ${error}  `);
  } else {
    lines.push('Cachés, temporales, descargas y herramientas que no pertenecen a ningún repositorio.  ');
  }
  lines.push(`Recuperable: **${formatBytes(model.recoverable)}** · bajo riesgo: **${formatBytes(model.lowRisk)}**`, '');
  const shown = model.candidates.filter((candidate) => candidate.action !== 'conservar' || candidate.disk >= SMALL_KEEP_BYTES);
  if (shown.length === 0) {
    lines.push('Sin candidatos.', '');
    return lines;
  }
  lines.push(
    '| Ruta | Tamaño | Última modificación | Qué es | Se regenera | Riesgo | Copia o evidencia | Acción sugerida | Motivo principal |',
    '|---|---:|---|---|---|---|---|---|---|',
    ...shown.map(row),
    '',
  );
  const hidden = model.candidates.length - shown.length;
  if (hidden > 0) lines.push(`_${hidden === 1 ? '1 ítem más se conserva y mide' : `${hidden} ítems más se conservan y miden`} menos de ${formatBytes(SMALL_KEEP_BYTES)}; están en el informe HTML._`, '');
  return lines;
}

export function renderMarkdown(model: ReportModel): string {
  const snapshot = model.snapshot;
  const lines: string[] = [
    `# Informe de Criba: ${snapshot.root}`,
    '',
    `Foto #${snapshot.id} del ${formatDate(snapshot.startedAt)}${model.analysisId ? ` · análisis #${model.analysisId}` : ''} · generado el ${formatDate(model.generatedAt)}. Escaneo en solo lectura; nada salió de la PC.`,
    '',
  ];
  if (snapshot.volumeTotal !== null && snapshot.volumeFree !== null) {
    lines.push(`- Libre ahora: **${formatBytes(snapshot.volumeFree)}** de ${formatBytes(snapshot.volumeTotal)}`);
  }
  lines.push(`- Bajo riesgo para borrar: **${formatBytes(model.totals.lowRisk)}** en ${countOf(model.totals.lowRiskCount, 'ítem', 'ítems')}`);
  lines.push(`- Riesgo medio, para revisar: **${formatBytes(model.totals.medium)}** en ${countOf(model.totals.mediumCount, 'ítem', 'ítems')}`);
  if (model.volume) {
    const delta = model.unexplainedDelta !== null && model.previous ? ` (${formatDelta(model.unexplainedDelta)} desde la foto #${model.previous.id})` : '';
    lines.push(`- Espacio no explicado: ${formatBytes(model.volume.unexplained)}${delta}`);
  }
  lines.push('');
  if (model.warnings.length > 0) lines.push('> **Avisos**', ...model.warnings.map((warning) => `> - ${warning}`), '');

  const withCandidates = model.groups.filter((item) => item.candidates.length > 0);
  for (const item of withCandidates) lines.push(...group(item));
  const empty = model.groups.filter((item) => item.candidates.length === 0);
  if (empty.length > 0) lines.push(`Repos sin candidatos: ${empty.map((item) => item.summary.title).join(', ')}.`, '');

  lines.push(`## Qué creció desde la foto anterior`, '');
  if (!model.previous) lines.push('Es la primera foto completa de esta raíz: la próxima se va a poder comparar.', '');
  else if (model.growth.length === 0) lines.push(`Ninguna carpeta creció 100 MiB o más desde la foto #${model.previous.id}.`, '');
  else {
    lines.push('| Carpeta | Creció (propio) | Total | Ahora | Estado |', '|---|---:|---:|---:|---|');
    for (const change of model.growth) {
      lines.push(`| ${cell(code(change.path))} | ${formatDelta(change.own)} | ${formatDelta(change.delta)} | ${change.after === null ? '—' : formatBytes(change.after)} | ${change.status} |`);
    }
    lines.push('');
  }

  lines.push('## Zonas que requieren administrador (solo se informan)', '', '| Zona | Tamaño | Herramienta de Windows | A tener en cuenta |', '|---|---:|---|---|');
  for (const zone of model.zones) {
    lines.push(`| ${cell(zone.name)} | ${zone.size === null ? '—' : formatBytes(zone.size)} (${cell(zone.sizeNote)}) | ${cell(zone.tool)} | ${cell(zone.note)} |`);
  }
  lines.push('');

  lines.push('## Total y orden propuesto', '');
  lines.push(`Bajo riesgo para borrar: **${formatBytes(model.totals.lowRisk)}** en ${countOf(model.totals.lowRiskCount, 'ítem', 'ítems')}. Riesgo medio: ${formatBytes(model.totals.medium)} en ${countOf(model.totals.mediumCount, 'ítem', 'ítems')}.`, '');
  model.plan.forEach((step, index) => {
    lines.push(`${index + 1}. **${step.title}**${step.bytes ? ` (${formatBytes(step.bytes)})` : ''}: ${step.detail}`);
    const items = step.candidates.slice(0, 12);
    for (const candidate of items) {
      const detail =
        step.title === 'Fuera de Criba'
          ? `${formatBytes(candidate.disk)}: ${candidate.note ?? ''}`
          : `${formatBytes(candidate.freeable)}${candidate.command ? ` · ${code(candidate.command)}` : ''}`;
      lines.push(`   - ${code(candidate.path)} — ${detail}`);
    }
    if (step.candidates.length > items.length) lines.push(`   - … y ${step.candidates.length - items.length} más.`);
    if (step.title === 'Fuera de Criba') lines.push('   - Zonas que requieren administrador: ver la sección anterior.');
  });
  lines.push('', 'Nada se borra sin tu confirmación ítem por ítem (`criba delete`).', '');
  return lines.join('\n');
}
