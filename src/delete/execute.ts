// Ejecución de un ítem ya confirmado. Nunca robocopy: fs.rm no sigue junctions y maneja rutas
// largas. Antes de borrar una carpeta se renombra (sonda de «en uso» y para que nadie la vea a
// medio borrar) y se quitan sus enlaces internos, solo el enlace.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { countOf } from '../util/format.ts';
import type { DeleteResult, RemovedLink } from './journal.ts';
import type { LockInfo, Locks } from './locks.ts';
import { findLinks, removeLink } from './measure.ts';
import type { Verification } from './verify.ts';

const execFileAsync = promisify(execFile);

export const RENAME_SUFFIX = '.criba-borrando';

export interface CommandResult {
  code: number | null;
  output: string;
}

export type CommandRunner = (command: string, shell: 'cmd' | 'powershell', cwd: string) => Promise<CommandResult>;

/** Corre el comando oficial de una regla y junta la salida (se muestra el final si falla). */
export const runShellCommand: CommandRunner = (command, shell, cwd) =>
  new Promise((resolve) => {
    const child =
      shell === 'powershell'
        ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { cwd, windowsHide: true })
        : spawn('cmd.exe', ['/d', '/s', '/c', `"${command}"`], { cwd, windowsHide: true, windowsVerbatimArguments: true });
    let output = '';
    const collect = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-16_000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => resolve({ code: null, output: error.message }));
    child.on('close', (code) => resolve({ code, output }));
  });

export interface ExecOutcome {
  result: DeleteResult;
  details: string[];
  leftovers: string[];
  linksRemoved: RemovedLink[];
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? 'ERROR';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.split('\n')[0] ?? error.message : String(error);
}

/** EPERM o EBUSY al renombrar o borrar: algo adentro está abierto. */
export function isInUseError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

const IN_USE_HINT = 'hay algo abierto adentro: un archivo, un programa o una terminal parada en esa carpeta';

/** Renombra con dos reintentos cortos: un antivirus o el indexador pueden tener un archivo un instante. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!isInUseError(error) || attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

/** Primer nombre libre del estilo `<ruta>.criba-borrando`, `-2`, `-3`… */
export function freeName(target: string, suffix = RENAME_SUFFIX): string {
  let candidate = `${target}${suffix}`;
  for (let n = 2; fs.existsSync(candidate); n++) candidate = `${target}${suffix}-${n}`;
  return candidate;
}

/** Quita los enlaces internos y después borra la carpeta. Lanza si algo falla. */
export async function removeTree(dir: string, removed: RemovedLink[]): Promise<void> {
  for (const link of await findLinks(dir)) {
    removeLink(link.path);
    removed.push({ path: link.path, target: link.target });
  }
  fs.rmSync(dir, { recursive: true, force: false, maxRetries: 3, retryDelay: 200 });
}

/** Renombra, quita enlaces y borra. Si falla después de renombrar, la carpeta queda como resto. */
async function deleteFolder(
  target: string,
  onRenamed: (renamed: string) => void,
  onCleaned?: (renamed: string) => void,
): Promise<ExecOutcome> {
  const outcome: ExecOutcome = { result: 'borrado', details: [], leftovers: [], linksRemoved: [] };
  const renamed = freeName(target);
  try {
    await renameWithRetry(target, renamed);
  } catch (error) {
    outcome.result = isInUseError(error) ? 'en uso' : 'fallo';
    outcome.details.push(
      isInUseError(error)
        ? `No se pudo renombrar (${errorCode(error)}): ${IN_USE_HINT}. No se tocó nada.`
        : `No se pudo renombrar: ${errorText(error)}. No se tocó nada.`,
    );
    return outcome;
  }
  onRenamed(renamed);
  try {
    await removeTree(renamed, outcome.linksRemoved);
    onCleaned?.(renamed);
  } catch (error) {
    outcome.result = 'fallo';
    outcome.leftovers.push(renamed);
    outcome.details.push(
      `El borrado se cortó (${errorCode(error)}: ${errorText(error)}). Quedó como ${path.win32.basename(renamed)}; el próximo criba delete ofrece terminarla.`,
    );
  }
  if (outcome.linksRemoved.length > 0) {
    outcome.details.push(`${countOf(outcome.linksRemoved.length, 'enlace interno quitado', 'enlaces internos quitados')}; sus destinos no se tocaron.`);
  }
  return outcome;
}

function deleteFile(target: string): ExecOutcome {
  try {
    fs.rmSync(target, { force: false, maxRetries: 2, retryDelay: 200 });
    return { result: 'borrado', details: [], leftovers: [], linksRemoved: [] };
  } catch (error) {
    return {
      result: isInUseError(error) ? 'en uso' : 'fallo',
      details: [isInUseError(error) ? `No se pudo borrar (${errorCode(error)}): está abierto.` : `No se pudo borrar: ${errorText(error)}.`],
      leftovers: [],
      linksRemoved: [],
    };
  }
}

async function removeWorktree(target: string, mainRoot: string, onRenamed: (renamed: string) => void): Promise<ExecOutcome> {
  const outcome: ExecOutcome = { result: 'borrado', details: [], leftovers: [], linksRemoved: [] };
  // Sonda: si algo está abierto adentro, git lo borraría a medias.
  const probe = freeName(target, '.criba-sonda');
  try {
    await renameWithRetry(target, probe);
  } catch (error) {
    outcome.result = isInUseError(error) ? 'en uso' : 'fallo';
    outcome.details.push(`No se pudo renombrar para probar (${errorCode(error)}): ${IN_USE_HINT}. No se tocó nada.`);
    return outcome;
  }
  try {
    await renameWithRetry(probe, target);
  } catch (error) {
    outcome.result = 'fallo';
    outcome.details.push(`Quedó renombrado como ${probe} (${errorText(error)}): devolvele su nombre antes de usarlo.`);
    return outcome;
  }
  try {
    for (const link of await findLinks(target)) {
      removeLink(link.path);
      outcome.linksRemoved.push({ path: link.path, target: link.target });
    }
  } catch (error) {
    outcome.result = 'fallo';
    outcome.details.push(`No se pudieron quitar los enlaces internos: ${errorText(error)}. No se corrió git.`);
    return outcome;
  }
  if (outcome.linksRemoved.length > 0) {
    outcome.details.push(
      `${countOf(outcome.linksRemoved.length, 'enlace interno quitado', 'enlaces internos quitados')} antes de git; el diario guarda sus destinos.`,
    );
  }
  try {
    await execFileAsync('git', ['-C', mainRoot, 'worktree', 'remove', target], { windowsHide: true, maxBuffer: 1024 * 1024 });
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? errorText(error)).trim().split(/\r?\n/)[0] ?? '';
    outcome.result = 'fallo';
    outcome.details.push(`git worktree remove se negó: ${stderr}`);
    return outcome;
  }
  // Git no quita las junctions y deja la carpeta (sale igual con código 0): se termina con fs.rm.
  if (fs.existsSync(target)) {
    const rest = await deleteFolder(target, onRenamed);
    outcome.leftovers.push(...rest.leftovers);
    outcome.linksRemoved.push(...rest.linksRemoved);
    if (rest.result !== 'borrado') {
      outcome.result = 'fallo';
      outcome.details.push(`git quitó el worktree pero no la carpeta: ${rest.details.join(' ')}`);
    }
  }
  return outcome;
}

async function deleteEntries(
  verification: Verification,
  onRenamed: (renamed: string, original: string) => void,
  onCleaned: (renamed: string) => void,
): Promise<ExecOutcome> {
  const outcome: ExecOutcome = { result: 'borrado', details: [], leftovers: [], linksRemoved: [] };
  const ready = verification.entries.filter((entry) => entry.ok);
  let done = 0;
  let inUse = 0;
  let failed = 0;
  for (const entry of ready) {
    const result = entry.isDir
      ? await deleteFolder(entry.path, (renamed) => onRenamed(renamed, entry.path), onCleaned)
      : deleteFile(entry.path);
    outcome.leftovers.push(...result.leftovers);
    outcome.linksRemoved.push(...result.linksRemoved);
    if (result.result === 'borrado') done++;
    else if (result.result === 'en uso') inUse++;
    else {
      failed++;
      if (outcome.details.length < 5) outcome.details.push(`${entry.path}: ${result.details.join(' ')}`);
    }
  }
  const skipped = verification.entries.length - ready.length;
  outcome.details.unshift(
    `${countOf(done, 'entrada borrada', 'entradas borradas')} de ${verification.entries.length}` +
      (inUse ? `; ${countOf(inUse, 'en uso', 'en uso')}` : '') +
      (failed ? `; ${countOf(failed, 'falló', 'fallaron')}` : '') +
      (skipped ? `; ${countOf(skipped, 'salteada', 'salteadas')} en las comprobaciones` : '') +
      '.',
  );
  if (done === 0) outcome.result = inUse > 0 && failed === 0 ? 'en uso' : 'fallo';
  else if (done < verification.entries.length) outcome.result = 'parcial';
  return outcome;
}

export interface ExecuteOptions {
  locks: Locks;
  lock: LockInfo;
  runCommand: CommandRunner;
  /** Carpeta donde corre el comando oficial. */
  commandCwd: string;
}

export async function executeVerified(verification: Verification, options: ExecuteOptions): Promise<ExecOutcome> {
  const candidate = verification.candidate;
  const onRenamed = (renamed: string, original = candidate.path): void => options.locks.markRenamed(options.lock, renamed, original);
  const onCleaned = (renamed: string): void => options.locks.unmarkRenamed(options.lock, renamed);
  switch (verification.method) {
    case 'comando': {
      const command = candidate.command ?? '';
      const result = await options.runCommand(command, candidate.shell, options.commandCwd);
      const tail = result.output.trim().split(/\r?\n/).slice(-3).join(' · ');
      return result.code === 0
        ? { result: 'borrado', details: [`${command} terminó bien.`], leftovers: [], linksRemoved: [] }
        : {
            result: 'fallo',
            details: [`${command} terminó con código ${result.code ?? '—'}${tail ? `: ${tail}` : '.'}`],
            leftovers: [],
            linksRemoved: [],
          };
    }
    case 'worktree':
      return removeWorktree(candidate.path, verification.mainRoot ?? '', (renamed) => onRenamed(renamed));
    case 'carpeta':
      return deleteFolder(candidate.path, (renamed) => onRenamed(renamed), onCleaned);
    case 'archivo':
      return deleteFile(candidate.path);
    case 'entradas':
      return deleteEntries(verification, onRenamed, onCleaned);
  }
}

/** Termina de borrar un resto `.criba-borrando` de una sesión anterior. */
export async function finishLeftover(leftover: string): Promise<ExecOutcome> {
  const outcome: ExecOutcome = { result: 'borrado', details: [], leftovers: [], linksRemoved: [] };
  try {
    await removeTree(leftover, outcome.linksRemoved);
  } catch (error) {
    outcome.result = isInUseError(error) ? 'en uso' : 'fallo';
    outcome.leftovers.push(leftover);
    outcome.details.push(`${errorCode(error)}: ${errorText(error)}`);
  }
  return outcome;
}
