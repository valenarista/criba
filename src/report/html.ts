// Informe HTML autocontenido: sin recursos externos (CSS y JS en línea), así se abre sin red y
// nada sale de la PC.
import type { Candidate } from '../classify/types.ts';
import { countOf, formatBytes, formatCount, formatDate, formatDelta } from '../util/format.ts';
import { recoverableOf, SMALL_KEEP_BYTES, sortedReasons, type ReportGroup, type ReportModel } from './model.ts';

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const e = escapeHtml;

/** Ruta escapada que, si no entra, se corta después de una barra y no en medio de un nombre. */
function pathHtml(value: string): string {
  return e(value).replaceAll('\\', '\\<wbr>');
}

const RISK_RANK = { bajo: 0, medio: 1, alto: 2 } as const;

const KIND_LABEL: Record<string, string> = {
  protección: 'Protección',
  condición: 'Condición',
  riesgo: 'Riesgo',
  info: 'Dato',
};

const STYLE = `
:root {
  --bg: #f6f6f3; --surface: #ffffff; --surface-2: #f0efea; --text: #1d1d1b; --muted: #5f5e59;
  --border: #dddbd3; --accent: #2f5d50; --accent-soft: #e3eee9;
  --low: #1f6b45; --low-bg: #e2f1e8; --mid: #8a5a00; --mid-bg: #fbefd5; --high: #a3261d; --high-bg: #f9e1de;
  --code-bg: #f0efea; --shadow: 0 1px 2px rgba(0,0,0,.06);
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #161715; --surface: #1f201e; --surface-2: #272825; --text: #ecebe6; --muted: #a8a69e;
    --border: #383935; --accent: #8cc7b2; --accent-soft: #24352f;
    --low: #7fd3a4; --low-bg: #1e3328; --mid: #f0c36b; --mid-bg: #3a2f17; --high: #f29b92; --high-bg: #3d211e;
    --code-bg: #2a2b28; --shadow: none; color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --bg: #161715; --surface: #1f201e; --surface-2: #272825; --text: #ecebe6; --muted: #a8a69e;
  --border: #383935; --accent: #8cc7b2; --accent-soft: #24352f;
  --low: #7fd3a4; --low-bg: #1e3328; --mid: #f0c36b; --mid-bg: #3a2f17; --high: #f29b92; --high-bg: #3d211e;
  --code-bg: #2a2b28; --shadow: none; color-scheme: dark;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 "Segoe UI", system-ui, -apple-system, sans-serif; }
main { max-width: 1480px; margin: 0 auto; padding: 24px 16px 64px; }
h1 { font-size: 26px; line-height: 1.2; margin: 4px 0 6px; letter-spacing: -0.01em; }
h2 { font-size: 19px; margin: 0; }
h3 { font-size: 16px; margin: 24px 0 8px; }
p { margin: 6px 0; }
a { color: var(--accent); }
code, .path { font-family: "Cascadia Mono", Consolas, ui-monospace, monospace; font-size: 12.5px; }
code { background: var(--code-bg); padding: 1px 5px; border-radius: 4px; }
.brand { font-weight: 700; color: var(--accent); letter-spacing: .08em; text-transform: uppercase; font-size: 12px; }
.meta { color: var(--muted); font-size: 13px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin: 20px 0; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; box-shadow: var(--shadow); }
.card .label { color: var(--muted); font-size: 13px; }
.card .value { font-size: 24px; font-weight: 650; margin-top: 2px; font-variant-numeric: tabular-nums; }
.card .sub { color: var(--muted); font-size: 12.5px; }
.card.low .value { color: var(--low); } .card.mid .value { color: var(--mid); }
.warnings { background: var(--mid-bg); border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; margin: 12px 0; font-size: 13.5px; }
.warnings ul { margin: 4px 0 0; padding-left: 20px; }
.filters { position: sticky; top: 0; z-index: 5; background: var(--bg); padding: 10px 0; display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; border-bottom: 1px solid var(--border); margin-bottom: 16px; }
.filters .chips { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; }
.filters .chips > span { color: var(--muted); font-size: 13px; margin-right: 4px; }
.chip { border: 1px solid var(--border); background: var(--surface); color: var(--text); border-radius: 999px; padding: 3px 11px; font: inherit; font-size: 13px; cursor: pointer; }
.chip[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--surface); }
.filters input[type="search"] { font: inherit; font-size: 14px; padding: 5px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); min-width: 220px; flex: 1 1 220px; max-width: 360px; }
.filters label { font-size: 13px; color: var(--muted); display: flex; gap: 6px; align-items: center; }
.group { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; margin: 14px 0; box-shadow: var(--shadow); }
.group > summary { list-style: none; cursor: pointer; padding: 14px 16px; display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: baseline; }
.group > summary::-webkit-details-marker { display: none; }
.group > summary::before { content: "▸"; color: var(--muted); margin-right: -8px; }
.group[open] > summary::before { content: "▾"; }
.group .totals { color: var(--muted); font-size: 13.5px; font-variant-numeric: tabular-nums; }
.group .totals b { color: var(--text); }
.group-meta { padding: 0 16px 8px; font-size: 13.5px; color: var(--muted); }
.group-meta ul { margin: 4px 0; padding-left: 20px; }
.table-wrap { overflow-x: auto; border-top: 1px solid var(--border); }
table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { position: sticky; top: 0; background: var(--surface-2); font-weight: 600; font-size: 12.5px; color: var(--muted); white-space: nowrap; }
th[data-sort] { cursor: pointer; user-select: none; }
th[data-sort]::after { content: " ↕"; opacity: .45; }
th[aria-sort="ascending"]::after { content: " ↑"; opacity: 1; }
th[aria-sort="descending"]::after { content: " ↓"; opacity: 1; }
td.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
td.col-path { min-width: 220px; max-width: 400px; }
td.col-path > .path { overflow-wrap: anywhere; }
.cmd code { word-break: break-all; }
td.date { white-space: nowrap; }
td .sub { display: block; color: var(--muted); font-size: 12px; }
td.what { min-width: 150px; max-width: 240px; }
td.regen { min-width: 140px; max-width: 220px; color: var(--muted); font-size: 12.5px; }
td .reasons { margin-top: 6px; font-size: 12.5px; color: var(--muted); }
td .reasons .more { color: var(--accent); }
tr.conservar td { color: var(--muted); }
tr.conservar td.col-path > .path { color: var(--text); }
.badge { display: inline-block; padding: 1px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.badge.bajo { color: var(--low); background: var(--low-bg); }
.badge.medio { color: var(--mid); background: var(--mid-bg); }
.badge.alto { color: var(--high); background: var(--high-bg); }
.action { font-weight: 600; white-space: nowrap; }
.action.borrar { color: var(--low); } .action.mover { color: var(--mid); } .action.conservar { color: var(--muted); }
.reasons summary { cursor: pointer; list-style-position: inside; }
.reasons ul { margin: 6px 0 0; padding-left: 18px; }
.reasons li { margin: 2px 0; }
.reasons .kind { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin-right: 4px; }
.cmd { margin-top: 4px; }
.empty-row td { color: var(--muted); font-style: italic; }
section.block { margin: 28px 0; }
ol.plan > li { margin: 10px 0; }
ol.plan .step-total { color: var(--muted); font-variant-numeric: tabular-nums; }
ol.plan ul { margin: 4px 0; padding-left: 20px; font-size: 13.5px; }
.final { background: var(--accent-soft); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; }
.final .big { font-size: 22px; font-weight: 650; color: var(--low); }
footer { color: var(--muted); font-size: 12.5px; margin-top: 40px; }
@media (max-width: 640px) {
  h1 { font-size: 22px; }
  td.col-path { min-width: 180px; }
}
`;

const SCRIPT = `
(function () {
  var state = { risk: 'todos', action: 'todas', q: '', small: false };
  function apply() {
    document.querySelectorAll('tbody[data-group]').forEach(function (body) {
      var visible = 0;
      body.querySelectorAll('tr[data-risk]').forEach(function (row) {
        var show = (state.risk === 'todos' || row.dataset.risk === state.risk)
          && (state.action === 'todas' || row.dataset.action === state.action)
          && (state.small || row.dataset.small !== '1')
          && (!state.q || row.dataset.text.indexOf(state.q) !== -1);
        row.hidden = !show;
        if (show) visible++;
      });
      var empty = body.querySelector('.empty-row');
      if (empty) empty.hidden = visible !== 0;
    });
  }
  document.querySelectorAll('.chip').forEach(function (chip) {
    chip.addEventListener('click', function () {
      var key = chip.dataset.filter;
      state[key] = chip.dataset.value;
      document.querySelectorAll('.chip[data-filter="' + key + '"]').forEach(function (other) {
        other.setAttribute('aria-pressed', String(other === chip));
      });
      apply();
    });
  });
  var search = document.getElementById('buscar');
  if (search) search.addEventListener('input', function () { state.q = search.value.trim().toLowerCase(); apply(); });
  var small = document.getElementById('chicos');
  if (small) small.addEventListener('change', function () { state.small = small.checked; apply(); });
  document.querySelectorAll('th[data-sort]').forEach(function (th) {
    th.addEventListener('click', function () {
      var table = th.closest('table');
      var body = table.querySelector('tbody');
      var index = Array.prototype.indexOf.call(th.parentNode.children, th);
      var descending = th.getAttribute('aria-sort') !== 'descending';
      table.querySelectorAll('th').forEach(function (other) { other.removeAttribute('aria-sort'); });
      th.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
      var rows = Array.prototype.slice.call(body.querySelectorAll('tr[data-risk]'));
      rows.sort(function (a, b) {
        var x = a.children[index], y = b.children[index];
        var vx = x.dataset.value, vy = y.dataset.value;
        var result = vx !== undefined && vy !== undefined ? Number(vx) - Number(vy) : x.textContent.localeCompare(y.textContent, 'es');
        return descending ? -result : result;
      });
      rows.forEach(function (row) { body.insertBefore(row, body.querySelector('.empty-row')); });
    });
  });
  apply();
})();
`;

function sizeCell(candidate: Candidate): string {
  const recoverable = recoverableOf(candidate);
  const main = candidate.action === 'conservar' ? formatBytes(candidate.disk) : formatBytes(candidate.freeable);
  const subs: string[] = [];
  if (candidate.action === 'conservar') subs.push('se conserva');
  else if (candidate.disk !== candidate.freeable) subs.push(`en disco ${formatBytes(candidate.disk)}`);
  if (candidate.files > 0) subs.push(countOf(candidate.files, 'archivo', 'archivos'));
  return `<td class="num" data-value="${candidate.action === 'conservar' ? candidate.disk : recoverable}">${e(main)}${subs.map((sub) => `<span class="sub">${e(sub)}</span>`).join('')}</td>`;
}

function dateCell(ms: number | null): string {
  const text = formatDate(ms);
  const [day, time] = text.split(' ');
  return time ? `${e(day ?? '')}<span class="sub">${e(time)}</span>` : e(text);
}

/** Motivos debajo de la ruta: el principal a la vista y el resto desplegable. */
function reasonsBlock(candidate: Candidate): string {
  const reasons = sortedReasons(candidate);
  const extra = candidate.entries ? [`${countOf(candidate.entries.length, 'entrada concreta', 'entradas concretas')}.`] : [];
  if (reasons.length === 0 && extra.length === 0) return '';
  const [first, ...rest] = reasons;
  const items = [...rest.map((reason) => `<li><span class="kind">${e(KIND_LABEL[reason.kind] ?? reason.kind)}</span>${e(reason.text)}</li>`), ...extra.map((text) => `<li>${e(text)}</li>`)];
  const summary = first ? `<span class="kind">${e(KIND_LABEL[first.kind] ?? first.kind)}</span>${e(first.text)}` : e(extra[0] ?? '');
  if (items.length === 0) return `<div class="reasons">${summary}</div>`;
  return `<details class="reasons"><summary>${summary} <span class="more">(+${items.length})</span></summary><ul>${items.join('')}</ul></details>`;
}

function candidateRow(candidate: Candidate): string {
  const small = candidate.action === 'conservar' && candidate.disk < SMALL_KEEP_BYTES;
  const scope = candidate.scope === 'old-entries' ? 'solo las entradas viejas' : candidate.scope === 'file' ? 'archivo' : '';
  const text = [candidate.path, candidate.what, candidate.ruleId, ...candidate.reasons.map((reason) => reason.text)].join(' ').toLowerCase();
  const what = [
    e(candidate.what),
    candidate.command && candidate.action !== 'conservar' ? `<div class="cmd"><code>${e(candidate.command)}</code></div>` : '',
    candidate.note ? `<span class="sub">${e(candidate.note)}</span>` : '',
    candidate.ruleSource === 'proyecto' ? '<span class="sub">regla del .criba.yml</span>' : '',
  ].join('');
  return [
    `<tr class="${candidate.action}" data-risk="${candidate.risk}" data-action="${candidate.action}" data-small="${small ? 1 : 0}" data-text="${e(text)}" id="${e(candidate.id)}">`,
    `<td class="col-path"><span class="path">${pathHtml(candidate.path)}</span>${scope ? `<span class="sub">${e(scope)}</span>` : ''}${reasonsBlock(candidate)}</td>`,
    sizeCell(candidate),
    `<td class="num date" data-value="${candidate.newestMtime ?? 0}">${dateCell(candidate.newestMtime)}</td>`,
    `<td class="what">${what}</td>`,
    `<td class="regen">${e(candidate.regenerates)}</td>`,
    `<td data-value="${RISK_RANK[candidate.risk]}"><span class="badge ${candidate.risk}">${e(candidate.risk)}</span></td>`,
    `<td>${candidate.copyOrEvidence ? e(candidate.copyOrEvidence) : '—'}</td>`,
    `<td><span class="action ${candidate.action}">${e(candidate.action)}</span></td>`,
    '</tr>',
  ].join('');
}

function groupMeta(group: ReportGroup): string {
  const summary = group.summary;
  if (summary.kind === 'sistema') {
    return '<div class="group-meta"><p>Cachés, temporales, descargas y herramientas que no pertenecen a ningún repositorio.</p></div>';
  }
  const parts: string[] = [];
  if (summary.root) parts.push(`<p>Raíz: <span class="path">${e(summary.root)}</span></p>`);
  const agents = [summary.agents.claude ? 'Claude Code' : null, summary.agents.codex ? 'Codex' : null].filter(Boolean).join(' y ');
  parts.push(
    `<p>Agentes: ${agents ? e(agents) : 'ninguno detectado'}${summary.agents.evidence.length ? ` <span class="sub">(${e(summary.agents.evidence.join('; '))})</span>` : ''} · .criba.yml: ${summary.rulesFile ? 'sí' : 'no'}</p>`,
  );
  for (const error of summary.rulesErrors) parts.push(`<p>⚠ ${e(error)}</p>`);
  const worktrees = summary.members.filter((member) => member.kind !== 'main');
  if (worktrees.length > 0) {
    const items = worktrees.map((member) => {
      const state = [
        member.branch ? `rama ${member.branch}` : 'HEAD separado',
        member.merged ? `integrada: ${member.merged}` : null,
        member.dirtyFiles ? `${member.dirtyFiles} cambios sin commitear` : null,
        member.unpushed ? `${member.unpushed} commits sin push` : null,
        member.outsideScan ? 'fuera del escaneo' : null,
        member.missing ? 'la carpeta ya no existe' : null,
      ].filter(Boolean);
      return `<li><span class="path">${e(member.root)}</span> — ${e(state.join(' · '))}</li>`;
    });
    parts.push(`<details><summary>${countOf(worktrees.length, 'worktree o submódulo', 'worktrees y submódulos')}</summary><ul>${items.join('')}</ul></details>`);
  }
  if (summary.externalPaths.length > 0) {
    const items = summary.externalPaths.map((external) => {
      const first = external.references[0];
      const where = first ? ` — ${e(first.source)}${first.line !== null ? `:${first.line}` : ''}${external.references.length > 1 ? ` y ${external.references.length - 1} más` : ''}` : '';
      return `<li><span class="path">${e(external.path)}</span>${external.what ? ` (${e(external.what)})` : ''}${where}</li>`;
    });
    parts.push(`<details><summary>${countOf(summary.externalPaths.length, 'carpeta externa', 'carpetas externas')} que nombra</summary><ul>${items.join('')}</ul></details>`);
  }
  return `<div class="group-meta">${parts.join('')}</div>`;
}

function groupSection(group: ReportGroup): string {
  const summary = group.summary;
  const rows = group.candidates.map(candidateRow).join('');
  return [
    `<details class="group" open id="grupo-${e(summary.key.replace(/[^a-z0-9]+/gi, '-'))}">`,
    `<summary><h2>${e(summary.title)}</h2><span class="totals">Recuperable <b>${e(formatBytes(group.recoverable))}</b> · bajo riesgo <b>${e(formatBytes(group.lowRisk))}</b> · ${countOf(group.candidates.length, 'ítem', 'ítems')}</span></summary>`,
    groupMeta(group),
    '<div class="table-wrap"><table>',
    '<thead><tr><th data-sort>Ruta</th><th data-sort>Tamaño</th><th data-sort>Última modificación</th><th>Qué es</th><th>Se regenera</th><th data-sort>Riesgo</th><th>Copia o evidencia</th><th data-sort>Acción sugerida</th></tr></thead>',
    `<tbody data-group="${e(summary.key)}">${rows}<tr class="empty-row" hidden><td colspan="8">Nada con este filtro.</td></tr></tbody>`,
    '</table></div></details>',
  ].join('');
}

export function renderHtml(model: ReportModel): string {
  const snapshot = model.snapshot;
  const volume = model.volume;
  const withCandidates = model.groups.filter((group) => group.candidates.length > 0);
  const withoutCandidates = model.groups.filter((group) => group.candidates.length === 0);
  const cards = [
    snapshot.volumeFree !== null && snapshot.volumeTotal !== null
      ? `<div class="card"><div class="label">Libre ahora</div><div class="value">${e(formatBytes(snapshot.volumeFree))}</div><div class="sub">de ${e(formatBytes(snapshot.volumeTotal))}</div></div>`
      : '',
    `<div class="card low"><div class="label">Bajo riesgo para borrar</div><div class="value">${e(formatBytes(model.totals.lowRisk))}</div><div class="sub">${countOf(model.totals.lowRiskCount, 'ítem', 'ítems')}</div></div>`,
    `<div class="card mid"><div class="label">Riesgo medio, para revisar</div><div class="value">${e(formatBytes(model.totals.medium))}</div><div class="sub">${countOf(model.totals.mediumCount, 'ítem', 'ítems')}</div></div>`,
    volume
      ? `<div class="card"><div class="label">Espacio no explicado</div><div class="value">${e(formatBytes(volume.unexplained))}</div><div class="sub">${model.unexplainedDelta !== null && model.previous ? `${e(formatDelta(model.unexplainedDelta))} desde la foto #${model.previous.id}` : 'sin foto anterior para comparar'}</div></div>`
      : '',
  ].join('');
  const warnings = model.warnings.length
    ? `<div class="warnings"><b>Avisos</b><ul>${model.warnings.map((warning) => `<li>${e(warning)}</li>`).join('')}</ul></div>`
    : '';
  const filters = `
<div class="filters" role="search">
  <input type="search" id="buscar" placeholder="Buscar ruta, tipo o motivo" aria-label="Buscar">
  <div class="chips"><span>Riesgo</span>${['todos', 'bajo', 'medio', 'alto'].map((value) => `<button class="chip" data-filter="risk" data-value="${value}" aria-pressed="${value === 'todos'}">${value}</button>`).join('')}</div>
  <div class="chips"><span>Acción</span>${['todas', 'borrar', 'mover', 'conservar'].map((value) => `<button class="chip" data-filter="action" data-value="${value}" aria-pressed="${value === 'todas'}">${value}</button>`).join('')}</div>
  <label><input type="checkbox" id="chicos"> Mostrar lo que se conserva y mide menos de ${e(formatBytes(SMALL_KEEP_BYTES))}</label>
</div>`;
  const growth = model.previous
    ? model.growth.length > 0
      ? `<table><thead><tr><th>Carpeta</th><th>Creció (propio)</th><th>Total</th><th>Ahora</th><th>Estado</th></tr></thead><tbody>${model.growth
          .map(
            (change) =>
              `<tr><td class="col-path"><span class="path">${pathHtml(change.path)}</span></td><td class="num">${e(formatDelta(change.own))}</td><td class="num">${e(formatDelta(change.delta))}</td><td class="num">${change.after === null ? '—' : e(formatBytes(change.after))}</td><td>${e(change.status)}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '<p>Ninguna carpeta creció 100 MiB o más.</p>'
    : '<p>Es la primera foto completa de esta raíz: la próxima se va a poder comparar.</p>';
  const zones = `<div class="table-wrap"><table><thead><tr><th>Zona</th><th>Tamaño</th><th>Herramienta de Windows</th><th>A tener en cuenta</th></tr></thead><tbody>${model.zones
    .map(
      (zone) =>
        `<tr><td>${e(zone.name)}${zone.paths.length ? `<span class="sub path">${e(zone.paths.join(' · '))}</span>` : ''}</td><td class="num">${zone.size === null ? '—' : e(formatBytes(zone.size))}<span class="sub">${e(zone.sizeNote)}</span></td><td>${e(zone.tool)}</td><td>${e(zone.note)}</td></tr>`,
    )
    .join('')}</tbody></table></div>`;
  const plan = model.plan
    .map((step) => {
      const items =
        step.title === 'Fuera de Criba'
          ? [
              ...step.candidates.slice(0, 8).map((candidate) => `<li><span class="path">${e(candidate.path)}</span> (${e(formatBytes(candidate.disk))}): ${e(candidate.note ?? '')}</li>`),
              '<li>Zonas que requieren administrador: ver la sección anterior.</li>',
            ]
          : step.candidates.slice(0, 12).map(
              (candidate) =>
                `<li><a href="#${e(candidate.id)}"><span class="path">${e(candidate.path)}</span></a> — ${e(formatBytes(candidate.freeable))}${candidate.command ? ` · <code>${e(candidate.command)}</code>` : ''}</li>`,
            );
      const more = step.candidates.length > 12 && step.title !== 'Fuera de Criba' ? `<li>… y ${step.candidates.length - 12} más.</li>` : '';
      return `<li><b>${e(step.title)}</b>${step.bytes ? ` <span class="step-total">${e(formatBytes(step.bytes))}</span>` : ''}<p>${e(step.detail)}</p><ul>${items.join('')}${more}</ul></li>`;
    })
    .join('');
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Informe de Criba</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header>
  <div class="brand">Criba</div>
  <h1>Qué se puede borrar en ${e(snapshot.root)} sin romper nada</h1>
  <p class="meta">Foto #${snapshot.id} del ${e(formatDate(snapshot.startedAt))}${model.analysisId ? ` · análisis #${model.analysisId}` : ''} · generado el ${e(formatDate(model.generatedAt))} · escaneo en solo lectura; nada salió de la PC.</p>
</header>
<section class="cards">${cards}</section>
${warnings}
${filters}
<section id="grupos">
${withCandidates.map(groupSection).join('\n')}
${withoutCandidates.length ? `<p class="meta">Repos sin candidatos: ${e(withoutCandidates.map((group) => group.summary.title).join(', '))}.</p>` : ''}
</section>
<section class="block">
<h3>Qué creció desde la foto anterior${model.previous ? ` (#${model.previous.id}, ${e(formatDate(model.previous.startedAt))})` : ''}</h3>
${model.previous && model.unexplainedDelta !== null ? `<p>Espacio no explicado: ${e(formatDelta(model.unexplainedDelta))}. Si crece sin que crezca ninguna carpeta, lo más probable es que sean puntos de restauración.</p>` : ''}
<div class="table-wrap">${growth}</div>
</section>
<section class="block">
<h3>Zonas que requieren administrador (solo se informan)</h3>
${zones}
</section>
${volume ? `<section class="block"><h3>Espacio no explicado</h3><p>Usado ${e(formatBytes(volume.used))} − escaneado ${e(formatBytes(volume.scanned))} − archivos de sistema ${e(formatBytes(volume.systemFiles))} = <b>${e(formatBytes(volume.unexplained))}</b>. Incluye metadatos de NTFS, puntos de restauración, almacenamiento reservado y carpetas sin acceso. Lo útil es cómo cambia entre fotos.</p></section>` : ''}
<section class="block final" id="final">
<h3>Total y orden propuesto</h3>
<p>Bajo riesgo para borrar: <span class="big">${e(formatBytes(model.totals.lowRisk))}</span> en ${countOf(model.totals.lowRiskCount, 'ítem', 'ítems')}. Riesgo medio, para revisar con el agente de cada repo: ${e(formatBytes(model.totals.medium))} en ${countOf(model.totals.mediumCount, 'ítem', 'ítems')}.</p>
<ol class="plan">${plan}</ol>
<p class="meta">Nada se borra sin tu confirmación ítem por ítem («criba delete»).</p>
</section>
<footer>Generado por Criba en esta PC. El informe no usa recursos externos.</footer>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
