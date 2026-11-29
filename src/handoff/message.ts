// Mensaje para el agente que trabaja en un repo: contexto, candidatos con su evidencia, las
// comprobaciones que tiene que hacer y el bloque de respuesta que Criba importa.
import { randomBytes } from 'node:crypto';
import type { Candidate, GroupSummary } from '../classify/types.ts';
import type { SnapshotRow } from '../store/db.ts';
import { formatBytes, formatDate } from '../util/format.ts';
import { sortedReasons } from '../report/model.ts';

export const VERDICT_FENCE = 'criba-veredicto';
export const VERDICTS = ['borrar', 'conservar', 'dudoso'] as const;
export const CHECKS = ['referencias', 'trabajo_activo', 'worktrees', 'evidencia'] as const;

export type AgentName = 'Claude Code' | 'Codex';

export interface AgentChoice {
  agent: AgentName | null;
  why: string;
}

/** El agente al que va dirigido el mensaje: el detectado, o el más activo si hay dos. */
export function chooseAgent(group: GroupSummary): AgentChoice {
  const { claude, codex, claudeLastActivity, codexLastActivity, evidence } = group.agents;
  const why = evidence.join('; ');
  if (claude && codex) {
    const agent: AgentName = (codexLastActivity ?? 0) > (claudeLastActivity ?? 0) ? 'Codex' : 'Claude Code';
    return { agent, why: `${why}. Se usan los dos; va dirigido al que trabajó más recientemente.` };
  }
  if (claude) return { agent: 'Claude Code', why };
  if (codex) return { agent: 'Codex', why };
  return { agent: null, why: 'No se detectó ningún agente (sin CLAUDE.md, AGENTS.md ni sesiones).' };
}

export function newLote(title: string, now = Date.now()): string {
  const d = new Date(now);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const slug = title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'repo';
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-${slug}-${randomBytes(2).toString('hex')}`;
}

export interface HandoffInput {
  lote: string;
  group: GroupSummary;
  candidates: Candidate[];
  snapshot: SnapshotRow;
  analysisId: number;
  agent: AgentChoice;
  now?: number;
}

function itemSection(candidate: Candidate): string[] {
  const lines = [
    `### ${candidate.id} — ${candidate.what} (${formatBytes(candidate.action === 'conservar' ? candidate.disk : candidate.freeable)})`,
    '',
    `- Ruta: \`${candidate.path}\`${candidate.scope === 'old-entries' ? ' (solo las entradas viejas)' : candidate.scope === 'file' ? ' (archivo)' : ''}`,
    `- Última modificación: ${formatDate(candidate.newestMtime)}`,
    `- Se regenera: ${candidate.regenerates}`,
    `- Riesgo según Criba: ${candidate.risk} · acción que propone: ${candidate.action}`,
  ];
  if (candidate.copyOrEvidence) lines.push(`- Copia o evidencia: ${candidate.copyOrEvidence}`);
  if (candidate.command) lines.push(`- Comando oficial que usaría Criba: \`${candidate.command}\``);
  const reasons = sortedReasons(candidate);
  if (reasons.length > 0) {
    lines.push('- Lo que Criba ya comprobó:');
    for (const reason of reasons) lines.push(`  - ${reason.kind}: ${reason.text}`);
  }
  lines.push('');
  return lines;
}

export function buildHandoffMessage(input: HandoffInput): string {
  const { lote, group, candidates, snapshot, agent } = input;
  const now = input.now ?? Date.now();
  const root = group.root ?? group.title;
  const worktrees = group.members.filter((member) => member.kind !== 'main');
  const free =
    snapshot.volumeFree !== null && snapshot.volumeTotal !== null
      ? `${formatBytes(snapshot.volumeFree)} libres de ${formatBytes(snapshot.volumeTotal)}`
      : 'poco espacio libre';
  const template = {
    criba: 1,
    lote,
    repo: root,
    items: candidates.map((candidate) => ({
      id: candidate.id,
      ruta: candidate.path,
      veredicto: '',
      motivo: '',
      comprobado: [] as string[],
    })),
  };
  const lines: string[] = [
    `# Revisión antes de liberar espacio: ${group.title} (lote ${lote})`,
    '',
    `Para: ${agent.agent ?? 'el agente que trabaje en este repositorio'}${agent.why ? ` — ${agent.why}` : ''}`,
    '',
    'Este mensaje lo generó Criba, una herramienta local que audita el disco de esta PC. Antes de borrar algo de este repositorio quiero tu revisión final.',
    '',
    '**No borres, muevas ni modifiques nada.** Solo leé, comprobá y respondé. El borrado lo hago yo después, ítem por ítem, con Criba.',
    '',
    '## Contexto',
    '',
    `- Repositorio: \`${root}\``,
  ];
  if (worktrees.length > 0) {
    lines.push(`- Worktrees y submódulos: ${worktrees.length}`);
    for (const member of worktrees) {
      const state = [
        member.branch ? `rama ${member.branch}` : 'HEAD separado',
        member.merged ? `integrada: ${member.merged}` : null,
        member.dirtyFiles ? `${member.dirtyFiles} cambios sin commitear` : null,
        member.unpushed ? `${member.unpushed} commits sin push` : null,
      ].filter(Boolean);
      lines.push(`  - \`${member.root}\` (${state.join(', ')})`);
    }
  }
  if (group.externalPaths.length > 0) {
    lines.push(`- Carpetas fuera del repo que el repo nombra: ${group.externalPaths.map((external) => `\`${external.path}\``).join(', ')}`);
  }
  lines.push(
    `- Disco ${snapshot.root}: ${free}. Foto #${snapshot.id} del ${formatDate(snapshot.startedAt)}, análisis #${input.analysisId}, mensaje del ${formatDate(now)}.`,
    '- Criba ya buscó rutas absolutas en scripts y configuración, junctions que apunten a estas carpetas, actividad reciente, sesiones de agentes y el estado de git. Lo que no puede ver: rutas relativas, convenciones del proyecto, trabajo que tengas planeado y si algo es evidencia aunque no esté en artifacts/.',
    '',
    'Por qué pido esta revisión (pasó en limpiezas anteriores):',
    '- Una carpeta con nombre de copia vieja de build tenía el JDK y la caché de Gradle de las builds; se borró y se rompió la compilación.',
    '- Un node_modules era el destino de junctions de otros worktrees.',
    '- Otra sesión de agente estaba usando la misma ruta.',
    '- Las carpetas artifacts/ guardan evidencia (APK, hashes, manifiestos, logs, intentos fallidos) y no se borran sin aprobación explícita.',
    '',
    `## Candidatos (${candidates.length})`,
    '',
  );
  for (const candidate of candidates) lines.push(...itemSection(candidate));
  lines.push(
    '## Qué te pido que compruebes en cada ítem',
    '',
    '1. **Referencias**: buscá la ruta y su nombre en scripts, package.json, setup.json, configuración de build (Gradle, Expo, Docker), CI, `.env`, CLAUDE.md y AGENTS.md, incluidas rutas relativas como `../build`.',
    '2. **Trabajo activo**: si se está usando ahora (servidor de desarrollo, build en curso, emulador, otra sesión de agente) o si está en tus planes inmediatos.',
    '3. **Worktrees**: si otro worktree depende de la ruta (junctions, node_modules compartidos) y, para un worktree, si su rama está integrada y sin cambios pendientes.',
    '4. **Evidencia**: si guarda APK, hashes, manifiestos, logs o intentos fallidos que haya que conservar; si hay una copia, si coincide.',
    '',
    'Usá solo comandos de lectura (por ejemplo `git status`, `git worktree list`, `git log`, `rg -n "<nombre>"`, `Get-ChildItem`). No ejecutes nada que borre o modifique (`rm`, `Remove-Item`, `git clean`, `git worktree remove`, `npm cache clean`…).',
    '',
    '## Formato de respuesta',
    '',
    'Explicá lo que encontraste y terminá con **un** bloque como este, completando `veredicto`, `motivo` y `comprobado` en cada ítem. Criba lo importa con `criba import`.',
    '',
    '- `veredicto`: `"borrar"`, `"conservar"` o `"dudoso"`. Si no pudiste comprobar algo, usá `"dudoso"`.',
    '- `motivo`: obligatorio y concreto (archivo:línea si encontraste una referencia).',
    `- \`comprobado\`: cuáles de estas comprobaciones hiciste: ${CHECKS.map((check) => `"${check}"`).join(', ')}.`,
    '- No cambies `id` ni `ruta`, y no agregues ítems.',
    '',
    `\`\`\`${VERDICT_FENCE}`,
    JSON.stringify(template, null, 2),
    '```',
    '',
  );
  return lines.join('\n');
}
