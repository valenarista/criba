// Sesión de criba delete: elige los candidatos, termina restos de sesiones anteriores, comprueba
// cada ítem, pregunta, ejecuta, anota en el diario y compara el espacio liberado con lo esperado.
// Con `plan` hace las mismas comprobaciones sin reservar, sin sonda, sin borrar y sin diario.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Analysis, Candidate } from '../classify/types.ts';
import type { Io } from '../cli/io.ts';
import { renderPairs } from '../cli/table.ts';
import { claudeActivity, codexActivity, type AgentActivity } from '../repos/sessions.ts';
import { volumeInfo } from '../scan/volume.ts';
import type { SnapshotRow, Store } from '../store/db.ts';
import { countOf, formatBytes, formatDate } from '../util/format.ts';
import { pathKey } from '../util/paths.ts';
import { executeVerified, finishLeftover, RENAME_SUFFIX, runShellCommand, type CommandRunner, type ExecOutcome } from './execute.ts';
import { guardReason, protectedPaths } from './guard.ts';
import { appendJournal, journalFile, pendingLeftovers, type DeleteResult, type JournalEntry } from './journal.ts';
import { lockRenamed, Locks } from './locks.ts';
import { measureDir, resolveLink } from './measure.ts';
import { listProcesses, type ProcessInfo } from './processes.ts';
import { ago, expectedFreed, verifyCandidate, type DeleteContext, type Verification } from './verify.ts';

const DAY = 86_400_000;
const RISK_ORDER = { bajo: 0, medio: 1, alto: 2 } as const;

/** Devuelve la respuesta, o null si la entrada se cerró (Ctrl+C): se toma como «q». */
export type Prompt = (question: string) => Promise<string | null>;

export interface DeleteFilter {
  ids?: string[];
  group?: string;
  risk?: 'bajo' | 'medio';
}

export interface DeleteSessionOptions extends DeleteFilter {
  store: Store;
  snapshot: SnapshotRow;
  analysis: Analysis;
  io: Io;
  dataDir: string;
  plan: boolean;
  prompt?: Prompt;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  listProcesses?: () => Promise<ProcessInfo[]>;
  agentActivity?: () => Promise<AgentActivity[]>;
  runCommand?: CommandRunner;
  freeSpace?: (anyPath: string) => Promise<number | null>;
  /** Si pasó más que esto entre las comprobaciones y el «sí», se repiten (por defecto 2 min). */
  recheckAfterMs?: number;
  session?: string;
}

export interface ItemReport {
  id: string;
  path: string;
  result: DeleteResult | 'se puede borrar';
  confirmation: 'simple' | 'reforzada' | null;
  expected: number;
  details: string[];
}

export interface DeleteSessionResult {
  items: ItemReport[];
  freeBefore: number | null;
  freeAfter: number | null;
  quit: boolean;
}

function cached<T>(load: () => Promise<T>, ttlMs: number, now: () => number): () => Promise<T> {
  let value: Promise<T> | null = null;
  let loadedAt = 0;
  return () => {
    if (!value || now() - loadedAt > ttlMs) {
      loadedAt = now();
      const pending = load();
      pending.catch(() => {
        if (value === pending) value = null;
      });
      value = pending;
    }
    return value;
  };
}

function mainReason(candidate: Candidate): string {
  return (candidate.reasons.find((reason) => reason.kind === 'protección') ?? candidate.reasons[0])?.text ?? '';
}

export function selectCandidates(analysis: Analysis, filter: DeleteFilter): { selected: Candidate[]; notes: string[] } {
  const notes: string[] = [];
  const needle = filter.group?.toLowerCase();
  const groupOk = (candidate: Candidate): boolean => {
    if (!needle) return true;
    const group = analysis.groups.find((item) => item.key === candidate.groupKey);
    return !!group && (group.title.toLowerCase().includes(needle) || (group.root ?? '').toLowerCase().includes(needle));
  };
  let pool = analysis.candidates.filter(groupOk);
  const ids = (filter.ids ?? []).map((id) => id.toLowerCase());
  if (ids.length > 0) {
    for (const id of ids) {
      const found = pool.find((candidate) => candidate.id === id);
      if (!found) notes.push(`${id}: no está en el análisis de ahora (el id cambia si cambia la ruta o la regla).`);
      else if (found.action === 'conservar') notes.push(`${id} se conserva (riesgo ${found.risk}): ${mainReason(found)} Criba no lo borra.`);
    }
    pool = pool.filter((candidate) => ids.includes(candidate.id));
  }
  if (filter.risk) pool = pool.filter((candidate) => candidate.risk === filter.risk);
  const toMove = pool.filter((candidate) => candidate.action === 'mover');
  if (toMove.length > 0) {
    notes.push(`${countOf(toMove.length, 'ítem es', 'ítems son')} para mover: eso todavía no lo hace criba delete.`);
  }
  const selected = pool
    .filter((candidate) => candidate.action === 'borrar' && candidate.risk !== 'alto')
    .sort((a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk] || b.freeable - a.freeable);
  return { selected, notes };
}

function methodText(verification: Verification): string {
  const candidate = verification.candidate;
  const links = verification.measured?.links.length ?? 0;
  const linkText = countOf(links, 'enlace interno', 'enlaces internos');
  const name = path.win32.basename(candidate.path);
  switch (verification.method) {
    case 'comando':
      return `Comando oficial (${candidate.shell === 'powershell' ? 'PowerShell' : 'cmd'}): ${candidate.command}`;
    case 'worktree':
      return `git -C "${verification.mainRoot ?? '?'}" worktree remove "${candidate.path}" (sin --force)${links ? `, antes de quitar ${linkText}` : ''}; si deja la carpeta, fs.rm`;
    case 'carpeta':
      return `Renombrar a ${name}${RENAME_SUFFIX}${links ? `, quitar ${linkText} (solo el enlace)` : ''} y fs.rm recursivo`;
    case 'archivo':
      return 'fs.rm del archivo';
    case 'entradas': {
      const ok = verification.entries.filter((entry) => entry.ok).length;
      return `${ok} de ${countOf(verification.entries.length, 'entrada vieja', 'entradas viejas')}, una por una (renombrar y fs.rm); la carpeta queda`;
    }
  }
}

function commandOf(verification: Verification): string | null {
  if (verification.method === 'comando') return verification.candidate.command;
  if (verification.method === 'worktree') return `git -C "${verification.mainRoot ?? ''}" worktree remove "${verification.candidate.path}"`;
  return null;
}

function printCard(io: Io, label: string, verification: Verification, now: number): void {
  const candidate = verification.candidate;
  const measured = verification.measured;
  io.out('');
  io.out(`${label} ${candidate.what} · riesgo ${candidate.risk} · ${candidate.id}`);
  const size =
    verification.method === 'entradas'
      ? `${formatBytes(expectedFreed(verification))} liberables en ${countOf(verification.entries.filter((entry) => entry.ok).length, 'entrada', 'entradas')}`
      : measured
        ? `${formatBytes(measured.freeable)} liberables · ${countOf(measured.files, 'archivo', 'archivos')} · últ. mod. ${formatDate(measured.newestMtime)}` +
          (Math.abs(measured.freeable - candidate.freeable) > 1024 ** 2 ? ` (en la foto: ${formatBytes(candidate.freeable)})` : '')
        : `${formatBytes(candidate.freeable)} según la foto`;
  const pairs: Array<[string, string]> = [
    ['Ruta', candidate.path],
    ['Tamaño', size],
    ['Se regenera', candidate.regenerates],
  ];
  const reasons = candidate.reasons.slice(0, 3).map((reason) => reason.text);
  if (reasons.length > 0) pairs.push(['Motivos', reasons.join(' · ')]);
  if (verification.verdict) {
    const verdict = verification.verdict;
    pairs.push(['Agente', `dijo «${verdict.verdict}» ${ago(now, verdict.importedAt)}: ${verdict.reason}`]);
  }
  if (candidate.note) pairs.push(['Nota', candidate.note]);
  pairs.push(['Método', methodText(verification)]);
  io.out(renderPairs(pairs));
  for (const note of verification.notes) io.out(`  ✓ ${note}`);
  for (const warning of verification.warnings) io.out(`  ⚠ ${warning}`);
  if (verification.blocks.length > 0) {
    io.out('  ✗ No se borra:');
    for (const block of verification.blocks) io.out(`    · ${block}`);
  } else if (verification.confirmation === 'reforzada') {
    io.out('  ! Confirmación reforzada:');
    for (const reason of verification.confirmReasons) io.out(`    · ${reason}`);
  }
}

async function ask(prompt: Prompt, io: Io, verification: Verification): Promise<'sí' | 'no' | 'salir'> {
  const answer = await prompt('¿Borrar? [s/N/q] ');
  if (answer === null) return 'salir';
  const normalized = answer.trim().toLowerCase();
  if (normalized === 'q' || normalized === 'salir') return 'salir';
  if (!['s', 'si', 'sí', 'y', 'yes'].includes(normalized)) return 'no';
  if (verification.confirmation === 'reforzada') {
    const name = path.win32.basename(verification.candidate.path);
    const typed = await prompt(`Para confirmar, escribí el nombre «${name}»: `);
    if (typed === null) return 'salir';
    if (typed.trim().toLowerCase() !== name.toLowerCase()) {
      io.out('  No coincide: no se borra.');
      return 'no';
    }
  }
  return 'sí';
}

const RESULT_TEXT: Record<DeleteResult, string> = {
  borrado: '✓ Borrado',
  parcial: '◐ Borrado en parte',
  fallo: '✗ Falló',
  'en uso': '✗ En uso',
  bloqueado: '✗ Bloqueado',
  salteado: '– Salteado',
  'ya no existe': '– Ya no existe',
};

export async function runDeleteSession(options: DeleteSessionOptions): Promise<DeleteSessionResult> {
  const { io, store, snapshot, analysis, plan, dataDir } = options;
  const now = options.now ?? Date.now;
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  const home = options.home ?? env.USERPROFILE ?? os.homedir();
  const session = options.session ?? `${process.pid}-${now().toString(36)}`;
  const locks = new Locks(dataDir, session);
  const freeSpace = options.freeSpace ?? (async (anyPath: string) => (await volumeInfo(anyPath).catch(() => null))?.free ?? null);
  const runCommand = options.runCommand ?? runShellCommand;
  const recheckAfterMs = options.recheckAfterMs ?? 120_000;
  const prompt: Prompt = options.prompt ?? (async () => null);
  const ctx: DeleteContext = {
    store,
    snapshot,
    analysis,
    dataDir,
    env,
    home,
    now,
    locks,
    protectedList: protectedPaths({ env, home, dataDir, analysis }),
    snapshotLinks: store.links(snapshot.id).map(resolveLink),
    processes: cached(options.listProcesses ?? listProcesses, 10_000, now),
    agentActivity: cached(options.agentActivity ?? (async () => [...(await claudeActivity(home)), ...(await codexActivity(home))]), 10_000, now),
    recentMs: 7 * DAY,
  };
  const result: DeleteSessionResult = { items: [], freeBefore: null, freeAfter: null, quit: false };
  const journal = (entry: Omit<JournalEntry, 'at' | 'session' | 'analysis' | 'snapshot'>): void => {
    if (plan) return;
    appendJournal(dataDir, { at: new Date(now()).toISOString(), session, analysis: analysis.id, snapshot: snapshot.id, ...entry });
  };
  const entryFor = (verification: Verification, result: DeleteResult, details: string[], extra: Partial<JournalEntry> = {}) => {
    const candidate = verification.candidate;
    return {
      id: candidate.id,
      path: candidate.path,
      scope: candidate.scope,
      rule: candidate.ruleId,
      what: candidate.what,
      method: verification.method,
      command: commandOf(verification),
      expected: candidate.freeable,
      measured: verification.measured || verification.entries.length > 0 ? expectedFreed(verification) : null,
      freeBefore: null,
      freeAfter: null,
      result,
      details,
      confirmation: null,
      verdict: verification.verdict?.verdict ?? null,
      leftovers: [],
      linksRemoved: [],
      ...extra,
    };
  };

  // ── Restos de sesiones anteriores ─────────────────────────────────────────────
  const stale = locks.stale();
  const leftovers = pendingLeftovers(dataDir, stale);
  if (plan) {
    if (leftovers.length > 0) {
      io.out(`Hay ${countOf(leftovers.length, 'carpeta', 'carpetas')} a medio borrar de sesiones anteriores; criba delete (sin --plan) ofrece terminarlas.`);
    }
  } else {
    for (const lock of stale) {
      if (lockRenamed(lock).some((item) => fs.existsSync(item.renamed))) continue;
      locks.remove(lock);
      io.out(`Se quitó una reserva vieja de ${lock.path} (el proceso ${lock.pid} ya no existe).`);
    }
    for (const leftover of leftovers) {
      io.out('');
      io.out(`Quedó a medio borrar: ${leftover.path}`);
      io.out(`  Era ${leftover.original} (${formatDate(Date.parse(leftover.since))}).`);
      const guard = guardReason(leftover.path, ctx.protectedList);
      if (guard || !path.win32.basename(leftover.path).toLowerCase().includes(RENAME_SUFFIX)) {
        io.out(`  ✗ No se toca: ${guard ?? 'no tiene el nombre que le pone Criba.'}`);
        continue;
      }
      const answer = await prompt('¿Terminar de borrarla? [s/N/q] ');
      if (answer === null || answer.trim().toLowerCase() === 'q') {
        result.quit = true;
        return result;
      }
      if (!['s', 'si', 'sí', 'y', 'yes'].includes(answer.trim().toLowerCase())) continue;
      const acquired = locks.acquire(leftover.path, now());
      if (!('lock' in acquired)) {
        io.out(`  ✗ Otra sesión la está borrando (pid ${acquired.holder.pid}).`);
        continue;
      }
      let outcome: ExecOutcome;
      let measured: number | null = null;
      const freeBefore = await freeSpace(leftover.path);
      try {
        measured = (await measureDir(leftover.path).catch(() => null))?.freeable ?? null;
        outcome = await finishLeftover(leftover.path);
      } finally {
        locks.release(acquired.lock);
        for (const lock of stale) {
          if (lockRenamed(lock).some((item) => pathKey(item.renamed) === pathKey(leftover.path))) {
            if (!lockRenamed(lock).some((item) => fs.existsSync(item.renamed))) locks.remove(lock);
          }
        }
      }
      const freeAfter = await freeSpace(leftover.path);
      io.out(`  ${RESULT_TEXT[outcome.result]}${outcome.details.length ? `: ${outcome.details.join(' ')}` : '.'}`);
      appendJournal(dataDir, {
        at: new Date(now()).toISOString(),
        session,
        analysis: analysis.id,
        snapshot: snapshot.id,
        id: null,
        path: leftover.path,
        scope: 'dir',
        rule: null,
        what: `Resto de ${leftover.original}`,
        method: 'terminar',
        command: null,
        expected: null,
        measured,
        freeBefore,
        freeAfter,
        result: outcome.result,
        details: outcome.details,
        confirmation: 'simple',
        verdict: null,
        leftovers: outcome.leftovers,
        linksRemoved: outcome.linksRemoved,
      });
    }
  }

  // ── Selección ─────────────────────────────────────────────────────────────────
  const { selected, notes } = selectCandidates(analysis, options);
  for (const note of notes) io.out(note);
  if (selected.length === 0) {
    io.out('No hay nada para borrar: el análisis no propone «borrar» para lo que pediste.');
    return result;
  }
  result.freeBefore = await freeSpace(snapshot.root);
  io.out('');
  io.out(
    `${plan ? 'Plan, sin borrar nada' : 'Borrado'}: ${countOf(selected.length, 'ítem', 'ítems')} del análisis #${analysis.id ?? '—'} (foto #${snapshot.id} de ${ago(now(), snapshot.startedAt)}).` +
      (result.freeBefore !== null ? ` Espacio libre: ${formatBytes(result.freeBefore)}.` : ''),
  );
  if (!plan) io.out('Para cada uno: s = borrar, Enter = no, q = terminar. Lo que se conserva nunca se ofrece.');

  // ── Ítems ─────────────────────────────────────────────────────────────────────
  for (const [index, candidate] of selected.entries()) {
    const label = `[${index + 1}/${selected.length}]`;
    io.progress(`Comprobando ${candidate.path}…`);
    let verification = await verifyCandidate(ctx, candidate);
    io.endProgress();
    const report: ItemReport = { id: candidate.id, path: candidate.path, result: 'ya no existe', confirmation: null, expected: 0, details: [] };
    result.items.push(report);
    if (!verification.exists) {
      io.out('');
      io.out(`${label} ${candidate.path}: ya no existe (quizás se borró con una carpeta de arriba).`);
      journal(entryFor(verification, 'ya no existe', []));
      continue;
    }
    printCard(io, label, verification, now());
    if (verification.blocks.length > 0) {
      report.result = 'bloqueado';
      report.details = verification.blocks;
      journal(entryFor(verification, 'bloqueado', verification.blocks));
      continue;
    }
    report.confirmation = verification.confirmation;
    report.expected = expectedFreed(verification);
    if (plan) {
      report.result = 'se puede borrar';
      io.out(`  → Se puede borrar, con confirmación ${verification.confirmation}.`);
      continue;
    }
    const answer = await ask(prompt, io, verification);
    if (answer === 'salir') {
      report.result = 'salteado';
      result.quit = true;
      break;
    }
    if (answer === 'no') {
      report.result = 'salteado';
      journal(entryFor(verification, 'salteado', [], { confirmation: null }));
      continue;
    }
    // Si pasó mucho desde las comprobaciones, se repiten.
    if (now() - verification.checkedAt > recheckAfterMs) {
      io.progress('Pasó un rato: comprobando de nuevo…');
      const again = await verifyCandidate(ctx, candidate);
      io.endProgress();
      if (!again.exists || again.blocks.length > 0) {
        const details = again.exists ? again.blocks : ['Ya no existe.'];
        report.result = again.exists ? 'bloqueado' : 'ya no existe';
        report.details = details;
        io.out(`  ✗ Cambió desde que preguntamos: ${details.join(' ')}`);
        journal(entryFor(again, report.result, details));
        continue;
      }
      verification = again;
    }
    const acquired = locks.acquire(candidate.path, now());
    if (!('lock' in acquired)) {
      const details = [`Otra sesión de Criba la reservó (pid ${acquired.holder.pid}).`];
      report.result = 'bloqueado';
      report.details = details;
      io.out(`  ✗ ${details[0]}`);
      journal(entryFor(verification, 'bloqueado', details));
      continue;
    }
    const freeBefore = await freeSpace(candidate.path);
    let outcome: ExecOutcome;
    io.progress(`Borrando ${candidate.path}…`);
    try {
      const group = analysis.groups.find((item) => item.key === candidate.groupKey);
      const commandCwd = [group?.root, path.win32.dirname(candidate.path), home].find((dir): dir is string => !!dir && fs.existsSync(dir)) ?? home;
      outcome = await executeVerified(verification, { locks, lock: acquired.lock, runCommand, commandCwd });
    } catch (error) {
      outcome = { result: 'fallo', details: [error instanceof Error ? error.message : String(error)], leftovers: [], linksRemoved: [] };
    } finally {
      io.endProgress();
      locks.release(acquired.lock);
    }
    const freeAfter = await freeSpace(candidate.path);
    report.result = outcome.result;
    report.details = outcome.details;
    const freed = freeBefore !== null && freeAfter !== null ? ` · espacio libre ${formatBytes(freeAfter)} (${freeAfter - freeBefore >= 0 ? '+' : ''}${formatBytes(freeAfter - freeBefore)})` : '';
    io.out(`  ${RESULT_TEXT[outcome.result]}${freed}.`);
    for (const detail of outcome.details) io.out(`    ${detail}`);
    journal(
      entryFor(verification, outcome.result, outcome.details, {
        confirmation: verification.confirmation,
        freeBefore,
        freeAfter,
        leftovers: outcome.leftovers,
        linksRemoved: outcome.linksRemoved,
      }),
    );
  }

  // ── Resumen ───────────────────────────────────────────────────────────────────
  io.out('');
  const count = (value: ItemReport['result']): number => result.items.filter((item) => item.result === value).length;
  if (plan) {
    const ready = result.items.filter((item) => item.result === 'se puede borrar');
    const reinforced = ready.filter((item) => item.confirmation === 'reforzada').length;
    io.out(
      `Resumen: ${countOf(ready.length, 'ítem se puede borrar', 'ítems se pueden borrar')}` +
        (reinforced ? ` (${reinforced} con confirmación reforzada)` : '') +
        `, ${countOf(count('bloqueado'), 'bloqueado', 'bloqueados')}` +
        (count('ya no existe') ? `, ${countOf(count('ya no existe'), 'ya no existe', 'ya no existen')}` : '') +
        `. Se liberarían unos ${formatBytes(ready.reduce((sum, item) => sum + item.expected, 0))}.`,
    );
    if (ready.length > 0) {
      io.out('Nada se reservó ni se borró. Para borrar, corré en una terminal (pide confirmación por ítem):');
      io.out(`  criba delete ${ready.map((item) => item.id).join(' ')}`);
    }
    return result;
  }
  result.freeAfter = await freeSpace(snapshot.root);
  const done = result.items.filter((item) => item.result === 'borrado' || item.result === 'parcial');
  const expected = done.reduce((sum, item) => sum + item.expected, 0);
  const labels: Array<[DeleteResult, string, string]> = [
    ['borrado', 'borrado', 'borrados'],
    ['parcial', 'borrado en parte', 'borrados en parte'],
    ['salteado', 'salteado', 'salteados'],
    ['bloqueado', 'bloqueado', 'bloqueados'],
    ['en uso', 'en uso', 'en uso'],
    ['fallo', 'falló', 'fallaron'],
    ['ya no existe', 'ya no existía', 'ya no existían'],
  ];
  const parts = labels.filter(([value]) => count(value) > 0).map(([value, one, many]) => countOf(count(value), one, many));
  io.out(`Resumen: ${parts.join(', ') || 'nada'}${result.quit ? ' (terminaste antes)' : ''}.`);
  if (result.freeBefore !== null && result.freeAfter !== null) {
    const real = result.freeAfter - result.freeBefore;
    io.out(
      `Espacio libre: ${formatBytes(result.freeBefore)} → ${formatBytes(result.freeAfter)} (${real >= 0 ? '+' : ''}${formatBytes(real)}). Se esperaban ${formatBytes(expected)}.`,
    );
    if (expected - real > Math.max(10 * 1024 ** 2, expected * 0.1)) {
      const causes = ['otros programas que escribieron en el disco mientras tanto'];
      if (selected.some((candidate) => candidate.command)) causes.push('comandos oficiales que limpian menos de lo que mide la carpeta');
      io.out(`  La diferencia puede venir de ${causes.join(' o de ')}. Los enlaces duros ya están descontados de lo esperado.`);
    }
  }
  if (result.items.some((item) => item.result === 'fallo')) io.out('Si quedó algo a medio borrar, el próximo criba delete ofrece terminarlo.');
  io.out(`Diario: ${journalFile(dataDir)}`);
  return result;
}
