// Comprobaciones de un candidato justo antes de preguntar (y otra vez antes de ejecutar si pasó
// tiempo). Todas son de solo lectura: lo que bloquea queda en `blocks` y el ítem no se ofrece.
import fs from 'node:fs';
import { SYSTEM_GROUP, type Analysis, type Candidate } from '../classify/types.ts';
import { inspectGit } from '../repos/git.ts';
import { agentInfoFor, type AgentActivity } from '../repos/sessions.ts';
import { checkCopyMatches } from '../rules/copy.ts';
import type { SnapshotRow, Store, VerdictRow } from '../store/db.ts';
import { countOf, formatBytes, formatDate } from '../util/format.ts';
import { isSameOrInside, normalizePath, pathKey } from '../util/paths.ts';
import { guardReason, type ProtectedPath } from './guard.ts';
import type { Locks } from './locks.ts';
import { inboundLinks, measureDir, measureFile, rootLinks, type Measured, type ResolvedLink } from './measure.ts';
import { describeUses, processesUsing, type ProcessInfo } from './processes.ts';

export type Method = 'comando' | 'worktree' | 'carpeta' | 'archivo' | 'entradas';

const MiB = 1024 ** 2;

export interface DeleteContext {
  store: Store;
  snapshot: SnapshotRow;
  analysis: Analysis;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  home: string;
  now: () => number;
  locks: Locks;
  protectedList: ProtectedPath[];
  /** Enlaces de la foto, con el destino resuelto. */
  snapshotLinks: ResolvedLink[];
  processes: () => Promise<ProcessInfo[]>;
  agentActivity: () => Promise<AgentActivity[]>;
  /** Actividad de agentes que bloquea (por defecto 7 días, como el análisis). */
  recentMs: number;
}

export interface EntryCheck {
  path: string;
  isDir: boolean;
  ok: boolean;
  reason: string | null;
  measured: Measured | null;
}

export interface Verification {
  candidate: Candidate;
  method: Method;
  exists: boolean;
  blocks: string[];
  warnings: string[];
  /** Datos que dan confianza (hashes verificados, enlaces que se quitan). */
  notes: string[];
  measured: Measured | null;
  entries: EntryCheck[];
  mainRoot: string | null;
  verdict: VerdictRow | null;
  confirmation: 'simple' | 'reforzada';
  confirmReasons: string[];
  checkedAt: number;
}

export function methodFor(candidate: Candidate): Method {
  if (candidate.scope === 'old-entries') return 'entradas';
  if (candidate.scope === 'file') return 'archivo';
  if (candidate.ruleId === 'merged-worktree') return 'worktree';
  if (candidate.command) return 'comando';
  return 'carpeta';
}

export function ago(now: number, ms: number): string {
  const minutes = Math.max(1, Math.round((now - ms) / 60_000));
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `hace ${hours} h`;
  return `hace ${Math.round(hours / 24)} días`;
}

/** Lo que se libera según la verificación (para comparar con el espacio libre real). */
export function expectedFreed(verification: Verification): number {
  if (verification.method === 'entradas') {
    return verification.entries.filter((entry) => entry.ok).reduce((sum, entry) => sum + (entry.measured?.freeable ?? 0), 0);
  }
  return verification.measured?.freeable ?? verification.candidate.freeable;
}

function oneDriveRoot(target: string, env: NodeJS.ProcessEnv): string | null {
  for (const cloud of [env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial]) {
    if (cloud && isSameOrInside(target, cloud)) return cloud;
  }
  return null;
}

async function processCheck(
  ctx: DeleteContext,
  target: string,
  ruleNames: readonly string[],
  onlyRuleNames = false,
): Promise<string | null> {
  let list: ProcessInfo[];
  try {
    list = await ctx.processes();
  } catch (error) {
    return `No se pudieron listar los procesos (${error instanceof Error ? error.message.split('\n')[0] : String(error)}): sin eso no se puede saber si está en uso.`;
  }
  const uses = processesUsing(target, list, ruleNames).filter((use) => !onlyRuleNames || use.byRule);
  if (uses.length === 0) return null;
  return `En uso: ${describeUses(uses)}. Cerralo y volvé a correr criba delete; Criba no cierra procesos.`;
}

/** Comprobaciones de una entrada de Temp: cada una se borra o se saltea por separado. */
async function checkEntry(ctx: DeleteContext, entry: string, liveLinks: ResolvedLink[]): Promise<EntryCheck> {
  const result: EntryCheck = { path: entry, isDir: false, ok: false, reason: null, measured: null };
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(entry);
  } catch {
    result.reason = 'ya no existe';
    return result;
  }
  if (stats.isSymbolicLink()) {
    result.reason = 'es un enlace';
    return result;
  }
  const guard = guardReason(entry, ctx.protectedList);
  if (guard) {
    result.reason = guard;
    return result;
  }
  result.isDir = stats.isDirectory();
  try {
    result.measured = result.isDir ? await measureDir(entry) : measureFile(entry);
  } catch {
    result.reason = 'no se pudo medir';
    return result;
  }
  const measured = result.measured;
  if (measured.unreadable.length > 0) result.reason = 'tiene carpetas que no se pueden listar';
  else if ((measured.newestMtime ?? 0) > ctx.snapshot.startedAt) result.reason = `cambió desde la foto (${formatDate(measured.newestMtime)})`;
  else if (inboundLinks(entry, liveLinks).length > 0) result.reason = 'es destino de un enlace';
  else {
    const inUse = await processCheck(ctx, entry, []);
    if (inUse) result.reason = inUse.startsWith('No se pudieron listar') ? 'no se pudieron listar los procesos' : 'la usa un proceso';
    else result.ok = true;
  }
  return result;
}

export async function verifyCandidate(ctx: DeleteContext, candidate: Candidate): Promise<Verification> {
  const now = ctx.now();
  const method = methodFor(candidate);
  const verification: Verification = {
    candidate,
    method,
    exists: true,
    blocks: [],
    warnings: [],
    notes: [],
    measured: null,
    entries: [],
    mainRoot: null,
    verdict: null,
    confirmation: 'simple',
    confirmReasons: [],
    checkedAt: now,
  };
  const { blocks, warnings, notes } = verification;
  const target = candidate.path;
  const activityMatters = candidate.activityMatters !== false;

  // Veredicto del agente y tipo de confirmación (no dependen del disco).
  const verdict = ctx.store.latestVerdict(candidate.id);
  verification.verdict = verdict && pathKey(verdict.path) === pathKey(target) ? verdict : null;
  if (verification.verdict && verification.verdict.verdict !== 'borrar') {
    verification.confirmReasons.push(`El agente del repo dijo «${verification.verdict.verdict}»: ${verification.verdict.reason}`);
  }
  if (candidate.risk === 'medio' && verification.verdict?.verdict !== 'borrar') {
    verification.confirmReasons.push(
      candidate.groupKey === SYSTEM_GROUP
        ? 'Es riesgo medio: confirmá escribiendo el nombre.'
        : 'Es riesgo medio y el agente del repo no confirmó «borrar».',
    );
  }
  const cloud = oneDriveRoot(target, ctx.env);
  if (cloud) verification.confirmReasons.push('Está en OneDrive: borrarlo también lo borra de la nube.');
  if (verification.confirmReasons.length > 0) verification.confirmation = 'reforzada';

  // Guarda final (en Temp se aplica a cada entrada: la carpeta no se borra).
  if (method !== 'entradas') {
    const guard = guardReason(target, ctx.protectedList, method === 'worktree' ? target : null);
    if (guard) blocks.push(`Ruta protegida: ${guard}`);
  }

  // Existe y es del mismo tipo.
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(target);
  } catch {
    verification.exists = false;
    return verification;
  }
  if (stats.isSymbolicLink()) blocks.push('La ruta ahora es un enlace: Criba no borra enlaces sueltos.');
  else if (method === 'archivo' ? !stats.isFile() : !stats.isDirectory()) blocks.push('Cambió de tipo desde el análisis.');
  if (blocks.length > 0) return verification;

  // Reservas de otras sesiones.
  const holder = ctx.locks.holder(target);
  if (holder) {
    blocks.push(`Otra sesión de Criba la reservó (pid ${holder.pid}, ${ago(now, holder.createdAt)}, sobre ${holder.path}).`);
  }

  const memberRoots = ctx.analysis.groups.flatMap((group) => group.members.filter((member) => !member.missing).map((member) => member.root));
  const liveLinks = [...ctx.snapshotLinks, ...rootLinks(memberRoots)];

  if (method === 'entradas') {
    const entries = candidate.entries ?? [];
    for (const entry of entries) verification.entries.push(await checkEntry(ctx, entry, liveLinks));
    const ok = verification.entries.filter((entry) => entry.ok);
    const skipped = verification.entries.filter((entry) => !entry.ok && entry.reason !== 'ya no existe');
    if (ok.length === 0) blocks.push('Ninguna de las entradas viejas se puede borrar ahora (cambiaron, están en uso o ya no existen).');
    if (skipped.length > 0) {
      const reasons = [...new Set(skipped.map((entry) => entry.reason))].slice(0, 3).join('; ');
      warnings.push(`${countOf(skipped.length, 'entrada se saltea', 'entradas se saltean')}: ${reasons}.`);
    }
    // La carpeta no se borra: solo cuentan los procesos que la regla pide cerrar.
    const ruleUse = candidate.processes.length > 0 ? await processCheck(ctx, target, candidate.processes, true) : null;
    if (ruleUse) blocks.push(ruleUse);
    return verification;
  }

  // Re-escaneo del subárbol.
  try {
    verification.measured = method === 'archivo' ? measureFile(target) : await measureDir(target);
  } catch (error) {
    blocks.push(`No se pudo medir: ${error instanceof Error ? error.message : String(error)}`);
    return verification;
  }
  const measured = verification.measured;
  if (measured.unreadable.length > 0) {
    const text = `No se pudo listar ${countOf(measured.unreadable.length, 'carpeta', 'carpetas')} adentro (por ejemplo ${measured.unreadable[0]}): no se puede comprobar que no haya enlaces.`;
    if (method === 'comando') warnings.push(text);
    else blocks.push(text);
  }
  const changed: string[] = [];
  // Más nuevo que lo que vio la foto (o que la foto misma, si no lo midió).
  if ((measured.newestMtime ?? 0) > (candidate.newestMtime ?? ctx.snapshot.startedAt)) {
    changed.push(`Cambió desde la foto: hay archivos modificados el ${formatDate(measured.newestMtime)}.`);
  }
  if (candidate.freeable > 0 && measured.freeable > candidate.freeable * 1.1 + MiB) {
    changed.push(`Creció desde la foto: ${formatBytes(candidate.freeable)} → ${formatBytes(measured.freeable)}.`);
  }
  if (activityMatters) blocks.push(...changed);
  else warnings.push(...changed);
  if (measured.hardlinked > 0) warnings.push(`${formatBytes(measured.hardlinked)} son enlaces duros: borrarlos no libera ese espacio.`);
  if (method !== 'comando' && measured.links.length > 0) {
    notes.push(`Tiene ${countOf(measured.links.length, 'enlace', 'enlaces')} adentro: se quita solo el enlace; el destino no se toca.`);
  }

  // Enlaces de afuera que apuntan adentro.
  const inbound = inboundLinks(target, liveLinks);
  if (inbound.length > 0) {
    blocks.push(`Es destino de ${inbound.length === 1 ? 'la junction' : `${inbound.length} enlaces, entre ellos`} ${inbound[0]?.path}: borrarla los rompe.`);
  }

  // Procesos.
  const inUse = await processCheck(ctx, target, candidate.processes);
  if (inUse) blocks.push(inUse);

  // Sesiones de agentes en el repo.
  if (activityMatters) {
    const containing = memberRoots.filter((root) => isSameOrInside(target, root));
    if (containing.length > 0) {
      const activity = await ctx.agentActivity();
      for (const root of containing) {
        const info = agentInfoFor(root, activity);
        const claude = info.claude?.lastActivity ?? 0;
        const codex = info.codex?.lastActivity ?? 0;
        const last = Math.max(claude, codex);
        if (last > 0 && now - last < ctx.recentMs) {
          blocks.push(`Sesión de ${claude >= codex ? 'Claude Code' : 'Codex'} en ${root} ${ago(now, last)}.`);
          break;
        }
      }
    }
  }

  // Worktree: estado de git en el momento.
  if (method === 'worktree') {
    const group = ctx.analysis.groups.find((item) => item.key === candidate.groupKey);
    const main = group?.members.find((member) => member.kind === 'main' && !member.missing)?.root ?? group?.root ?? null;
    verification.mainRoot = main && fs.existsSync(main) ? normalizePath(main) : null;
    if (!verification.mainRoot || pathKey(verification.mainRoot) === pathKey(target)) {
      blocks.push('No se encontró el repo principal del worktree.');
    }
    const state = await inspectGit(target);
    if (state.errors.length > 0 && !state.branch && state.merged === 'desconocido') blocks.push(`git: ${state.errors[0]}`);
    else {
      if (state.merged !== 'sí' && state.merged !== 'probable') blocks.push('La rama del worktree no está integrada.');
      if (state.dirtyFiles > 0) blocks.push(`Tiene ${countOf(state.dirtyFiles, 'archivo', 'archivos')} con cambios sin commitear.`);
      if ((state.unpushed ?? 0) > 0 && state.merged !== 'sí') blocks.push(`Tiene ${state.unpushed} commits que no están en ningún remoto.`);
    }
  }

  // Copias verificadas por hash, recalculadas ahora.
  if (candidate.copyMatches) {
    const check = await checkCopyMatches(candidate.copyMatches.source, candidate.copyMatches.copy);
    if (check.ok) notes.push(`${check.detail} (recalculado ahora)`);
    else blocks.push(`copy_matches: ${check.detail}`);
  }

  return verification;
}
