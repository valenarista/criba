// Repositorios git: raíces, worktrees y submódulos a partir de los marcadores del escaneo,
// y estado de cada uno con comandos de solo lectura (--no-optional-locks, sin fetch).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GitMarkerRow } from '../store/db.ts';
import { isSameOrInside, normalizePath, pathKey } from '../util/paths.ts';

const execFileAsync = promisify(execFile);

export type RepoKind = 'main' | 'worktree' | 'submodule';
export type MergeState = 'principal' | 'sí' | 'probable' | 'no' | 'desconocido';

export interface GitState {
  branch: string | null;
  defaultBranch: string | null;
  dirtyFiles: number;
  /** Commits que no están en el upstream (o en ningún remoto si no hay upstream). */
  unpushed: number | null;
  hasRemote: boolean;
  merged: MergeState;
  lastCommitAt: number | null;
  errors: string[];
}

export interface Repo {
  root: string;
  kind: RepoKind;
  /** Raíz del repositorio principal al que pertenece (igual a root si es principal). */
  mainRoot: string | null;
  gitDir: string | null;
  /** Dentro de carpetas de herramientas (AppData, .cache, node_modules…): no es un proyecto del usuario. */
  embedded: boolean;
  /** Worktree conocido por el repo principal pero fuera del área escaneada. */
  outsideScan: boolean;
  /** El repo principal declara el worktree pero la carpeta ya no existe. */
  missing: boolean;
  git: GitState | null;
}

export interface RepoGroup {
  key: string;
  name: string;
  main: Repo | null;
  members: Repo[];
}

export interface EmbeddedContext {
  home: string;
  prefixes: string[];
}

export function embeddedContext(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): EmbeddedContext {
  return { home, prefixes: embeddedPrefixes(env, home) };
}

function embeddedPrefixes(env: NodeJS.ProcessEnv, home: string): string[] {
  return [
    env.APPDATA ?? path.join(home, 'AppData', 'Roaming'),
    env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'),
    ...['.cache', '.claude', '.codex', '.vscode', '.cursor', '.cargo', '.rustup', 'go', '.gradle', '.m2', '.npm', '.nuget', '.bun', '.agents'].map(
      (name) => path.join(home, name),
    ),
    env.ProgramFiles ?? 'C:\\Program Files',
    env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    env.ProgramData ?? 'C:\\ProgramData',
    env.SystemRoot ?? 'C:\\Windows',
    'C:\\$Recycle.Bin',
  ];
}

/** Carpetas de herramientas (AppData, .cache, node_modules, Program Files…): lo que hay adentro no es un proyecto del usuario. */
export function isEmbeddedLocation(root: string, context: EmbeddedContext = embeddedContext()): boolean {
  if (/\\node_modules(\\|$)/i.test(root)) return true;
  if (isSameOrInside(root, context.home) && /^\.antigravity/i.test(path.win32.relative(context.home, root).split('\\')[0] ?? '')) {
    return true;
  }
  return context.prefixes.some((prefix) => isSameOrInside(root, prefix));
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function existsDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Repo principal al que apunta un gitdir de worktree o submódulo. */
export function resolveGitFile(gitdir: string): { kind: RepoKind; mainRoot: string | null; commonDir: string | null } {
  const commondir = readText(path.join(gitdir, 'commondir'))?.trim();
  if (commondir) {
    const common = normalizePath(path.win32.resolve(gitdir, commondir));
    return { kind: 'worktree', mainRoot: path.basename(common).toLowerCase() === '.git' ? path.dirname(common) : null, commonDir: common };
  }
  const match = /^(.*)\\\.git\\modules\\/i.exec(gitdir);
  if (match?.[1]) return { kind: 'submodule', mainRoot: normalizePath(match[1]), commonDir: null };
  const worktree = /^(.*)\\\.git\\worktrees\\[^\\]+$/i.exec(gitdir);
  if (worktree?.[1]) return { kind: 'worktree', mainRoot: normalizePath(worktree[1]), commonDir: null };
  return { kind: 'worktree', mainRoot: null, commonDir: null };
}

/** Worktrees que el repo principal tiene registrados en .git/worktrees/<nombre>/gitdir. */
export function registeredWorktrees(gitDir: string): string[] {
  const dir = path.join(gitDir, 'worktrees');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const result: string[] = [];
  for (const name of names) {
    const target = readText(path.join(dir, name, 'gitdir'))?.trim();
    if (!target) continue;
    const dotGit = normalizePath(target);
    result.push(path.basename(dotGit).toLowerCase() === '.git' ? path.dirname(dotGit) : dotGit);
  }
  return result;
}

export function discoverRepos(markers: readonly GitMarkerRow[], context: EmbeddedContext = embeddedContext()): Repo[] {
  const prefixes = context;
  const repos = new Map<string, Repo>();
  const add = (repo: Repo): void => {
    const key = pathKey(repo.root);
    if (!repos.has(key)) repos.set(key, repo);
  };
  for (const marker of markers) {
    const root = normalizePath(marker.path);
    if (marker.kind === 'dir') {
      add({
        root,
        kind: 'main',
        mainRoot: root,
        gitDir: marker.gitdir ? normalizePath(marker.gitdir) : path.join(root, '.git'),
        embedded: isEmbeddedLocation(root, prefixes),
        outsideScan: false,
        missing: false,
        git: null,
      });
    } else {
      const resolved = marker.gitdir ? resolveGitFile(marker.gitdir) : { kind: 'worktree' as const, mainRoot: null };
      add({
        root,
        kind: resolved.kind,
        mainRoot: resolved.mainRoot,
        gitDir: marker.gitdir,
        embedded: isEmbeddedLocation(root, prefixes),
        outsideScan: false,
        missing: false,
        git: null,
      });
    }
  }
  for (const repo of [...repos.values()]) {
    if (repo.kind !== 'main' || !repo.gitDir || repo.embedded) continue;
    for (const worktree of registeredWorktrees(repo.gitDir)) {
      if (repos.has(pathKey(worktree))) continue;
      add({
        root: worktree,
        kind: 'worktree',
        mainRoot: repo.root,
        gitDir: null,
        embedded: false,
        outsideScan: true,
        missing: !existsDir(worktree),
        git: null,
      });
    }
  }
  return [...repos.values()].sort((a, b) => a.root.localeCompare(b.root));
}

/** Agrupa worktrees y submódulos con su repo principal. Los embebidos quedan afuera. */
export function groupRepos(repos: readonly Repo[]): RepoGroup[] {
  const groups = new Map<string, RepoGroup>();
  for (const repo of repos) {
    if (repo.embedded) continue;
    const mainRoot = repo.mainRoot ?? repo.root;
    const key = pathKey(mainRoot);
    let group = groups.get(key);
    if (!group) {
      group = { key, name: path.basename(mainRoot), main: null, members: [] };
      groups.set(key, group);
    }
    if (repo.kind === 'main') group.main = repo;
    group.members.push(repo);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function git(cwd: string, args: string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['--no-optional-locks', '-C', cwd, ...args], {
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 60_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: (failure.stdout ?? '').trim(), stderr: (failure.stderr ?? failure.message ?? '').trim() };
  }
}

async function firstExistingRef(cwd: string, refs: string[]): Promise<string | null> {
  for (const ref of refs) {
    if ((await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok) return ref;
  }
  return null;
}

/** Estado del repo con comandos de solo lectura. */
export async function inspectGit(root: string): Promise<GitState> {
  const errors: string[] = [];
  const state: GitState = {
    branch: null,
    defaultBranch: null,
    dirtyFiles: 0,
    unpushed: null,
    hasRemote: false,
    merged: 'desconocido',
    lastCommitAt: null,
    errors,
  };
  const head = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!head.ok) {
    errors.push(head.stderr.split('\n')[0] ?? 'git falló');
    return state;
  }
  state.branch = head.stdout === 'HEAD' ? null : head.stdout;

  const status = await git(root, ['status', '--porcelain=v1', '--untracked-files=normal']);
  if (status.ok) state.dirtyFiles = status.stdout ? status.stdout.split('\n').length : 0;
  else errors.push('no se pudo leer git status');

  const remotes = await git(root, ['remote']);
  state.hasRemote = remotes.ok && remotes.stdout.length > 0;

  const originHead = await git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const originDefault = originHead.ok ? originHead.stdout : null;
  const localDefault = originDefault ? originDefault.replace(/^origin\//, '') : null;
  state.defaultBranch = await firstExistingRef(
    root,
    [localDefault, 'main', 'master', originDefault, 'origin/main', 'origin/master'].filter((ref): ref is string => !!ref),
  );

  const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const unpushed = upstream.ok
    ? await git(root, ['rev-list', '--count', '@{u}..HEAD'])
    : state.hasRemote
      ? await git(root, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])
      : await git(root, ['rev-list', '--count', 'HEAD']);
  if (unpushed.ok) state.unpushed = Number(unpushed.stdout);

  const last = await git(root, ['log', '-1', '--format=%ct']);
  if (last.ok && last.stdout) state.lastCommitAt = Number(last.stdout) * 1000;

  const defaults = [state.defaultBranch, originDefault].filter((ref): ref is string => !!ref);
  if (state.branch && defaults.some((ref) => ref === state.branch || ref === `origin/${state.branch}`)) {
    state.merged = 'principal';
  } else if (defaults.length > 0) {
    state.merged = 'no';
    for (const ref of defaults) {
      if ((await git(root, ['merge-base', '--is-ancestor', 'HEAD', ref])).ok) {
        state.merged = 'sí';
        break;
      }
    }
    if (state.merged === 'no' && state.defaultBranch) {
      // Integración por squash: los archivos que tocó la rama son idénticos en la principal.
      const base = await git(root, ['merge-base', 'HEAD', state.defaultBranch]);
      if (base.ok && base.stdout) {
        const changed = await git(root, ['diff', '--name-only', base.stdout, 'HEAD']);
        const files = changed.ok ? changed.stdout.split('\n').filter(Boolean) : [];
        if (changed.ok && files.length === 0) state.merged = 'sí';
        else if (files.length > 0 && files.join(' ').length < 20_000) {
          const same = await git(root, ['diff', '--quiet', 'HEAD', state.defaultBranch, '--', ...files]);
          if (same.ok) state.merged = 'probable';
        }
      }
    }
  }
  return state;
}

export async function inspectAll(repos: Repo[], concurrency = 4): Promise<void> {
  const queue = repos.filter((repo) => !repo.embedded && !repo.missing);
  const worker = async (): Promise<void> => {
    for (let repo = queue.shift(); repo; repo = queue.shift()) repo.git = await inspectGit(repo.root);
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}
