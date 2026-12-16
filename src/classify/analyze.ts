// Análisis de una foto: agrupa por repositorio, junta candidatos de las reglas generales y de
// los .criba.yml, y aplica las protecciones (evidencia, referencias, junctions, herramientas,
// actividad reciente, sesiones de agentes, estado de los worktrees).
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findTools } from '../repos/detectors.ts';
import {
  discoverRepos,
  embeddedContext,
  groupRepos,
  inspectAll,
  isEmbeddedLocation,
  type Repo,
  type RepoGroup,
} from '../repos/git.ts';
import {
  environmentReferences,
  isCloudOnly,
  repoReferences,
  userConfigReferences,
  type Reference,
} from '../repos/references.ts';
import { agentInfoFor, claudeActivity, codexActivity, type AgentActivity } from '../repos/sessions.ts';
import { checkCopyMatches } from '../rules/copy.ts';
import { loadGeneralRules, loadProjectRules } from '../rules/load.ts';
import { patternRelation, resolvePattern, staticPrefix } from '../rules/patterns.ts';
import type { Action, Conditions, GeneralRule, ProjectRules, Risk, RuleScope } from '../rules/schema.ts';
import { DirFlag } from '../scan/types.ts';
import type { DirStatRow, SnapshotRow, Store } from '../store/db.ts';
import { expandEnv } from '../system/env.ts';
import { countOf, formatBytes, formatCount, formatDate } from '../util/format.ts';
import { isDriveRoot, normalizePath, pathKey } from '../util/paths.ts';
import { DirIndex } from './dir-index.ts';
import {
  SYSTEM_GROUP,
  type Analysis,
  type Candidate,
  type CandidateScope,
  type ExternalPath,
  type GroupSummary,
  type Reason,
} from './types.ts';

const execFileAsync = promisify(execFile);
const DAY = 86_400_000;
const RISK_ORDER: Record<Risk, number> = { bajo: 0, medio: 1, alto: 2 };

export interface AnalyzeOptions {
  rules?: GeneralRule[];
  now?: number;
  /** Actividad reciente que sube el riesgo a alto (por defecto 7 días). */
  recentDays?: number;
  /** Tamaño mínimo para listar algo que no cumple la condición de su regla. */
  minListBytes?: number;
  /** Tamaño mínimo de un candidato de regla general (por defecto 5 MiB). */
  minCandidateBytes?: number;
  /** Variables extra para expandir rutas (los tests apuntan LOCALAPPDATA y USERPROFILE a carpetas temporales). */
  env?: NodeJS.ProcessEnv;
  /** Carpeta de usuario para las sesiones de agentes (por defecto, la real). */
  home?: string;
  environmentRefs?: Reference[];
  userConfigRefs?: Reference[];
  inspectGit?: boolean;
  onStep?: (step: string) => void;
}

interface RuleSpec {
  id: string;
  source: 'general' | 'proyecto';
  what: string;
  regenerates: string;
  risk: Risk;
  action: Action;
  command: string | null;
  shell: 'cmd' | 'powershell';
  note: string | null;
  processes: string[];
  tool: string | null;
  activityMatters: boolean;
  when: Conditions;
  scope: RuleScope;
  /** Para reglas de proyecto: grupo y raíz que resuelven los patrones relativos. */
  groupKey: string | null;
  projectRoot: string | null;
}

type RawKind = 'rule' | 'worktree' | 'external' | 'evidence' | 'unknown' | 'discard';

interface RawCandidate {
  path: string;
  scope: CandidateScope;
  spec: RuleSpec;
  kind: RawKind;
  priority: number;
  disk: number;
  freeable: number;
  files: number;
  newestMtime: number | null;
  maxPathLength: number;
  entries?: string[];
  /** Carpeta cuya actividad decide la condición de inactividad (proyecto, worktree…). */
  activityRoot?: string;
  reasons: Reason[];
  forceGroup?: string;
  repo?: Repo;
}

interface TaggedReference extends Reference {
  key: string;
  sourceKey: string;
  groupKey: string | null;
}

/** Como patternRelation, pero «contiene» solo cuenta si lo contenido existe en disco. */
function existingRelation(candidate: string, pattern: string): 'inside' | 'contains' | null {
  const relation = patternRelation(candidate, pattern);
  if (relation === 'contains' && !fs.existsSync(staticPrefix(pattern))) return null;
  return relation;
}

function maxRisk(a: Risk, b: Risk): Risk {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

function insideKey(childKey: string, parentKey: string): boolean {
  return childKey === parentKey || childKey.startsWith(parentKey.endsWith('\\') ? parentKey : `${parentKey}\\`);
}

function specFromRule(rule: GeneralRule): RuleSpec {
  return { ...rule, source: 'general', groupKey: null, projectRoot: null };
}

function candidateId(fullPath: string, ruleId: string): string {
  return `c${createHash('sha1').update(`${pathKey(fullPath)}|${ruleId}`).digest('hex').slice(0, 8)}`;
}

function daysAgo(now: number, ms: number): string {
  const days = Math.floor((now - ms) / DAY);
  if (days <= 0) {
    const hours = Math.max(1, Math.round((now - ms) / 3_600_000));
    return `hace ${hours} h`;
  }
  return days === 1 ? 'hace 1 día' : `hace ${days} días`;
}

async function userSid(): Promise<string> {
  try {
    const { stdout } = await execFileAsync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
    return /S-1-[\d-]+/.exec(stdout)?.[0] ?? 'S-desconocido';
  } catch {
    return 'S-desconocido';
  }
}

/** Rutas ignoradas por git dentro de un repo (git check-ignore --stdin, solo lectura). */
async function gitIgnored(root: string, paths: string[]): Promise<Set<string>> {
  const ignored = new Set<string>();
  if (paths.length === 0) return ignored;
  const relative = paths.map((item) => path.win32.relative(root, item).replace(/\\/g, '/'));
  const output = await new Promise<string>((resolve) => {
    const child = spawn('git', ['--no-optional-locks', '-C', root, 'check-ignore', '--stdin'], {
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(stdout));
    child.stdin.end(`${relative.join('\n')}\n`);
  });
  for (const line of output.split(/\r?\n/)) {
    if (line.trim()) ignored.add(pathKey(path.win32.resolve(root, line.trim())));
  }
  return ignored;
}

async function hasTrackedFiles(root: string, target: string): Promise<boolean> {
  try {
    const relative = path.win32.relative(root, target).replace(/\\/g, '/');
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-C', root, 'ls-files', '--', relative], {
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim().length > 0;
  } catch {
    return true;
  }
}

const HEAVY_NAMES = new Set([
  'node_modules', '.git', '.gradle', 'build', 'dist', 'out', 'target', '.next', '.nuxt', '.venv', 'venv', '__pycache__',
  '.turbo', 'coverage', '.cache', '.expo', '.cxx',
]);

const KNOWN_ROOT_NAMES = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'users', '$recycle.bin', 'system volume information',
  'recovery', 'perflogs', '$winreagent', '$windows.~bt', '$windows.~ws', 'esd', 'windows.old', 'inetpub', 'onedrivetemp',
  'config.msi', 'documents and settings', 'msocache', 'intel', 'amd', 'nvidia', 'hp', 'swsetup', 'drivers', 'xboxgames',
  '$sysreset', '$getcurrent', 'dell', 'lenovo', 'efi', 'boot', 'archivos de programa', 'system.sav',
]);

export async function analyzeSnapshot(store: Store, snapshot: SnapshotRow, options: AnalyzeOptions = {}): Promise<Analysis> {
  const started = Date.now();
  const now = options.now ?? Date.now();
  const recentMs = (options.recentDays ?? 7) * DAY;
  const minListBytes = options.minListBytes ?? 100 * 1024 ** 2;
  const minCandidateBytes = options.minCandidateBytes ?? 5 * 1024 ** 2;
  const step = options.onStep ?? (() => {});
  const env: NodeJS.ProcessEnv = { ...process.env, CRIBA_USER_SID: await userSid(), ...options.env };
  const home = options.home ?? env.USERPROFILE ?? os.homedir();
  const rules = options.rules ?? loadGeneralRules();
  const warnings: string[] = [];
  const index = new DirIndex(store.dirStats(snapshot.id));
  const rootKey = pathKey(snapshot.root);
  const withinRoot = (fullPath: string): boolean => insideKey(pathKey(fullPath), rootKey);
  if (snapshot.status !== 'complete') warnings.push(`La foto #${snapshot.id} no está completa: el análisis puede omitir carpetas.`);

  // ── Repositorios ─────────────────────────────────────────────────────────────
  step('Repositorios y worktrees');
  const embedded = embeddedContext(env, home);
  const isEmbedded = (fullPath: string): boolean => isEmbeddedLocation(fullPath, embedded);
  const repos = discoverRepos(store.gitMarkers(snapshot.id), embedded);
  if (options.inspectGit !== false) await inspectAll(repos);
  const repoGroups = groupRepos(repos);
  const members = repos
    .filter((repo) => !repo.embedded && !repo.missing)
    .map((repo) => ({ repo, key: pathKey(repo.root), groupKey: pathKey(repo.mainRoot ?? repo.root) }))
    .sort((a, b) => b.key.length - a.key.length);
  const memberOf = (fullPath: string) => {
    const key = pathKey(fullPath);
    return members.find((member) => insideKey(key, member.key));
  };

  // ── Sesiones de agentes ──────────────────────────────────────────────────────
  step('Sesiones de agentes');
  const activity: AgentActivity[] = [...(await claudeActivity(home)), ...(await codexActivity(home))];

  // ── Reglas de proyecto ───────────────────────────────────────────────────────
  // Cada worktree puede tener su propio .criba.yml (según la rama). El del grupo es el del repo
  // principal o, si no tiene, el primero que aparezca en sus worktrees.
  const projectRules = new Map<string, ProjectRules>();
  const memberRules = new Map<string, ProjectRules>();
  for (const group of repoGroups) {
    const ordered = [group.main, ...group.members.filter((member) => member !== group.main)].filter(
      (member): member is Repo => member !== null && !member.missing,
    );
    for (const member of ordered) {
      const loaded = loadProjectRules(member.root);
      if (!loaded) continue;
      memberRules.set(pathKey(member.root), loaded);
      warnings.push(...loaded.errors);
      if (!projectRules.has(group.key)) projectRules.set(group.key, loaded);
    }
  }
  const memberRootsOf = (groupKey: string): string[] =>
    members.filter((member) => member.groupKey === groupKey).map((member) => member.repo.root);
  const resolveForGroup = (groupKey: string, pattern: string): string[] => {
    const roots = memberRootsOf(groupKey);
    const resolved = new Set<string>();
    for (const root of roots.length > 0 ? roots : [groupKey]) {
      const value = resolvePattern(pattern, root, env);
      if (value) resolved.add(value);
    }
    return [...resolved];
  };

  // ── Referencias ──────────────────────────────────────────────────────────────
  step('Referencias en scripts y configuración');
  const references: TaggedReference[] = [];
  let filesRead = 0;
  let skippedCloud = 0;
  let ignoredReferences = 0;
  const tag = (reference: Reference, groupKey: string | null): TaggedReference => ({
    ...reference,
    key: pathKey(reference.path),
    sourceKey: reference.kind === 'archivo' || reference.kind === 'config-usuario' ? pathKey(reference.source) : '',
    groupKey,
  });
  for (const member of members) {
    const skipRoots = members.filter((other) => other !== member && insideKey(other.key, member.key)).map((other) => other.repo.root);
    const ignore = ((memberRules.get(member.key) ?? projectRules.get(member.groupKey))?.ignoreReferences ?? [])
      .map((pattern) => resolvePattern(pattern, member.repo.root, env))
      .filter((pattern): pattern is string => pattern !== null);
    const result = await repoReferences(member.repo.root, { skipRoots });
    filesRead += result.stats.filesRead;
    skippedCloud += result.stats.skippedCloud;
    for (const reference of result.references) {
      if (ignore.some((pattern) => patternRelation(reference.source, pattern) === 'inside')) {
        ignoredReferences++;
        continue;
      }
      references.push(tag(reference, member.groupKey));
    }
  }
  for (const reference of options.environmentRefs ?? (await environmentReferences())) references.push(tag(reference, null));
  for (const reference of options.userConfigRefs ?? (await userConfigReferences())) references.push(tag(reference, null));
  if (skippedCloud > 0) warnings.push(
      skippedCloud === 1
        ? 'Un archivo de un repo está solo en la nube (OneDrive) y no se leyó para buscar referencias.'
        : `${formatCount(skippedCloud)} archivos de repos están solo en la nube (OneDrive) y no se leyeron para buscar referencias.`,
    );
  if (ignoredReferences > 0) warnings.push(`${ignoredReferences === 1 ? 'Una referencia se ignoró' : `${formatCount(ignoredReferences)} referencias se ignoraron`} por «ignore_references» de algún .criba.yml.`);

  // ── Carpetas genéricas (nunca son «carpeta externa» de un repo) ──────────────
  const generic = new Set<string>();
  const addGeneric = (value: string | undefined): void => {
    if (value) generic.add(pathKey(value));
  };
  const userDirs = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'Escritorio', 'Documentos', 'Descargas', 'Dropbox', 'orca', 'orca\\projects', 'orca\\workspaces', 'AppData', 'AppData\\LocalLow', 'source', 'source\\repos', 'Projects', 'repos'];
  [home, path.dirname(home), env.APPDATA, env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramData, env.SystemRoot, env.PUBLIC, env.TEMP, env.TMP].forEach(addGeneric);
  for (const name of userDirs) addGeneric(path.join(home, name));
  for (const cloud of [env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial]) {
    if (!cloud) continue;
    addGeneric(cloud);
    for (const name of ['Documentos', 'Documents', 'Escritorio', 'Desktop', 'Imágenes', 'Pictures']) addGeneric(path.join(cloud, name));
  }
  for (const member of members) {
    let current = path.win32.dirname(member.repo.root);
    while (current !== path.win32.dirname(current)) {
      generic.add(pathKey(current));
      current = path.win32.dirname(current);
    }
  }
  const isGeneric = (fullPath: string): boolean => generic.has(pathKey(fullPath)) || isDriveRoot(fullPath);

  const externalFolderFor = (referenced: string): string | null => {
    if (memberOf(referenced)) return null;
    let current = normalizePath(referenced);
    for (;;) {
      const parent = path.win32.dirname(current);
      if (parent === current || isGeneric(parent)) break;
      current = parent;
    }
    if (isGeneric(current) || isEmbedded(current) || !withinRoot(current)) return null;
    if (!index.get(current) && !fs.existsSync(current)) return null;
    return current;
  };

  // Carpetas externas por grupo.
  const externals = new Map<string, Map<string, ExternalPath>>();
  const externalOwners = new Map<string, Set<string>>();
  const addExternal = (groupKey: string, folder: string, what: string | null, reference: TaggedReference | null): void => {
    const folderKey = pathKey(folder);
    let byFolder = externals.get(groupKey);
    if (!byFolder) externals.set(groupKey, (byFolder = new Map()));
    let entry = byFolder.get(folderKey);
    if (!entry) byFolder.set(folderKey, (entry = { path: normalizePath(folder), what, references: [] }));
    if (what && !entry.what) entry.what = what;
    if (reference && entry.references.length < 50) {
      entry.references.push({ source: reference.source, line: reference.line, excerpt: reference.excerpt });
    }
    externalOwners.set(folderKey, (externalOwners.get(folderKey) ?? new Set()).add(groupKey));
  };
  for (const reference of references) {
    if (!reference.groupKey) continue;
    const folder = externalFolderFor(reference.path);
    if (folder) addExternal(reference.groupKey, folder, null, reference);
  }
  for (const [groupKey, project] of projectRules) {
    for (const external of project.externalPaths) {
      for (const resolved of resolveForGroup(groupKey, external.path)) {
        if (withinRoot(resolved)) addExternal(groupKey, resolved, external.what, null);
      }
    }
  }
  const externalOwnerOf = (fullPath: string): string | null => {
    const key = pathKey(fullPath);
    for (const [folderKey, owners] of externalOwners) {
      if (insideKey(key, folderKey)) return owners.size === 1 ? ([...owners][0] as string) : SYSTEM_GROUP;
    }
    return null;
  };
  const groupOf = (fullPath: string): string => memberOf(fullPath)?.groupKey ?? externalOwnerOf(fullPath) ?? SYSTEM_GROUP;

  // ── Evidencia ────────────────────────────────────────────────────────────────
  const evidenceRule = rules.find((rule) => rule.match.type === 'evidence');
  const evidenceNames = new Set(
    rules.flatMap((rule) => (rule.match.type === 'evidence' ? rule.match.names.map((name) => name.toLowerCase()) : [])),
  );
  const evidenceDirs = new Map<string, { path: string; groupKey: string }>();
  for (const member of members) {
    for (const name of evidenceNames) {
      const direct = path.join(member.repo.root, name);
      if (fs.existsSync(direct)) evidenceDirs.set(pathKey(direct), { path: normalizePath(direct), groupKey: member.groupKey });
    }
  }
  for (const row of index.rows) {
    const name = path.win32.basename(row.path).toLowerCase();
    if (!evidenceNames.has(name) || /\\node_modules\\/i.test(row.path)) continue;
    const member = memberOf(row.path);
    if (member) evidenceDirs.set(pathKey(row.path), { path: row.path, groupKey: member.groupKey });
  }
  const evidencePatterns: Array<{ pattern: string; groupKey: string; label: string }> = [];
  for (const dir of evidenceDirs.values()) evidencePatterns.push({ pattern: dir.path, groupKey: dir.groupKey, label: dir.path });
  for (const [groupKey, project] of projectRules) {
    for (const pattern of project.evidence) {
      for (const resolved of resolveForGroup(groupKey, pattern)) evidencePatterns.push({ pattern: resolved, groupKey, label: pattern });
    }
  }

  // ── Candidatos ───────────────────────────────────────────────────────────────
  step('Reglas');
  const raw: RawCandidate[] = [];
  const fromRow = (row: DirStatRow, spec: RuleSpec, kind: RawKind, priority: number, extra: Partial<RawCandidate> = {}): void => {
    raw.push({
      path: row.path,
      scope: 'dir',
      spec,
      kind,
      priority,
      disk: row.disk,
      freeable: row.freeable,
      files: row.files,
      newestMtime: row.newestMtime,
      maxPathLength: row.maxPathLength,
      reasons: [],
      ...extra,
    });
  };
  const scopeAllows = (scope: RuleScope, fullPath: string): boolean => {
    const member = memberOf(fullPath);
    if (scope === 'proyecto') return member !== undefined;
    if (scope === 'sistema') return member === undefined;
    return member !== undefined || !isEmbedded(fullPath);
  };

  for (const [order, rule] of rules.entries()) {
    const spec = specFromRule(rule);
    const priority = 100 + order;
    const match = rule.match;
    switch (match.type) {
      case 'path': {
        for (const pattern of match.paths) {
          const expanded = expandEnv(pattern, env);
          if (!expanded) continue;
          for (const row of index.expand(normalizePath(expanded))) {
            if (scopeAllows(rule.scope, row.path)) fromRow(row, spec, 'rule', priority);
          }
        }
        break;
      }
      case 'dir-name': {
        const names = new Set(match.names.map((name) => name.toLowerCase()));
        const notInside = match.notInside.map((name) => name.toLowerCase());
        const found: DirStatRow[] = [];
        for (const row of index.rows) {
          const name = path.win32.basename(row.path).toLowerCase();
          if (!names.has(name)) continue;
          const ancestors = row.path.toLowerCase().split('\\').slice(0, -1);
          if (notInside.some((item) => ancestors.includes(item))) continue;
          if (!scopeAllows(rule.scope, row.path)) continue;
          const parent = path.win32.dirname(row.path);
          if (match.parentHas.length > 0) {
            const parentRow = index.get(parent);
            const hasMarker = match.parentHas.some((marker) =>
              marker.toLowerCase() === 'package.json' && parentRow
                ? (parentRow.flags & DirFlag.PACKAGE_JSON) !== 0
                : fs.existsSync(path.join(parent, marker)),
            );
            if (!hasMarker) continue;
          }
          found.push(row);
        }
        if (match.gitIgnored) {
          const byMember = new Map<string, DirStatRow[]>();
          for (const row of found) {
            const member = memberOf(row.path);
            if (!member) continue;
            byMember.set(member.repo.root, [...(byMember.get(member.repo.root) ?? []), row]);
          }
          for (const [root, rows] of byMember) {
            const ignored = await gitIgnored(root, rows.map((row) => row.path));
            for (const row of rows) {
              if (!ignored.has(pathKey(row.path))) continue;
              const tracked = await hasTrackedFiles(root, row.path);
              fromRow(row, spec, 'rule', priority, {
                activityRoot: root,
                ...(tracked
                  ? { reasons: [{ kind: 'protección', text: 'Tiene archivos versionados en git aunque la carpeta esté ignorada.' }] }
                  : {}),
              });
            }
          }
        } else {
          for (const row of found) {
            const parent = path.win32.dirname(row.path);
            const reasons: Reason[] = [];
            let rowSpec = spec;
            if (rule.id === 'node-modules' && !((index.get(parent)?.flags ?? 0) & DirFlag.LOCKFILE)) {
              reasons.push({ kind: 'riesgo', text: 'El proyecto no tiene lockfile: reinstalar puede traer otras versiones.' });
              rowSpec = { ...spec, risk: maxRisk(spec.risk, 'medio') };
            }
            fromRow(row, rowSpec, 'rule', priority, { activityRoot: parent, reasons });
          }
        }
        break;
      }
      case 'venv': {
        for (const row of index.rows) {
          if (!(row.flags & DirFlag.PYVENV_CFG) || !scopeAllows(rule.scope, row.path)) continue;
          const parent = path.win32.dirname(row.path);
          const manifest = ['requirements.txt', 'pyproject.toml', 'uv.lock', 'poetry.lock', 'Pipfile', 'environment.yml'].find((name) =>
            fs.existsSync(path.join(parent, name)),
          );
          fromRow(row, spec, 'rule', priority, {
            activityRoot: parent,
            reasons: manifest
              ? [{ kind: 'info', text: `Se puede reconstruir desde ${manifest}.` }]
              : [{ kind: 'riesgo', text: 'No hay requirements.txt, pyproject.toml ni lockfile al lado: reconstruirlo es manual.' }],
          });
        }
        break;
      }
      case 'suffix': {
        for (const row of index.rows) {
          if (!row.path.toLowerCase().endsWith(match.suffix.toLowerCase())) continue;
          if (match.contains && !fs.existsSync(path.join(row.path, match.contains))) continue;
          if (scopeAllows(rule.scope, row.path)) fromRow(row, spec, 'rule', priority);
        }
        break;
      }
      case 'old-entries': {
        const expanded = expandEnv(match.path, env);
        if (!expanded) break;
        const folder = normalizePath(expanded);
        if (!withinRoot(folder) || !fs.existsSync(folder)) break;
        const cutoff = now - match.olderThanDays * DAY;
        const stored = new Map(index.childrenOf(folder).map((row) => [pathKey(row.path), row]));
        const entries: string[] = [];
        let disk = 0;
        let files = 0;
        let newest = 0;
        let maxPathLength = 0;
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
          const full = path.join(folder, entry.name);
          const row = stored.get(pathKey(full));
          if (row) {
            if ((row.newestMtime ?? 0) >= cutoff) continue;
            entries.push(row.path);
            disk += row.disk;
            files += row.files;
            newest = Math.max(newest, row.newestMtime ?? 0);
            maxPathLength = Math.max(maxPathLength, row.maxPathLength);
            continue;
          }
          let stats: fs.Stats;
          try {
            stats = fs.lstatSync(full);
          } catch {
            continue;
          }
          if (stats.mtimeMs >= cutoff) continue;
          entries.push(normalizePath(full));
          newest = Math.max(newest, stats.mtimeMs);
          maxPathLength = Math.max(maxPathLength, full.length);
          if (stats.isFile()) {
            disk += (stats.blocks ?? 0) * 512;
            files++;
          }
        }
        if (entries.length === 0) break;
        raw.push({
          path: folder,
          scope: 'old-entries',
          spec,
          kind: 'rule',
          priority,
          disk,
          freeable: disk,
          files,
          newestMtime: newest || null,
          maxPathLength,
          entries,
          reasons: [{ kind: 'info', text: `${countOf(entries.length, 'entrada', 'entradas')} sin cambios hace más de ${match.olderThanDays} días; las más nuevas se conservan.` }],
        });
        break;
      }
      case 'files': {
        const expanded = expandEnv(match.path, env);
        if (!expanded) break;
        const folder = normalizePath(expanded);
        if (!withinRoot(folder)) break;
        let entries: fs.Dirent[] = [];
        try {
          entries = fs.readdirSync(folder, { withFileTypes: true });
        } catch {
          break;
        }
        const cutoff = now - match.olderThanDays * DAY;
        const patterns = match.patterns.map((pattern) => pattern.toLowerCase());
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const name = entry.name.toLowerCase();
          if (!patterns.some((pattern) => path.posix.matchesGlob(name, pattern))) continue;
          const full = path.join(folder, entry.name);
          let stats: fs.Stats;
          try {
            stats = fs.lstatSync(full);
          } catch {
            continue;
          }
          const disk = (stats.blocks ?? 0) * 512;
          if (stats.mtimeMs >= cutoff || stats.size < match.minBytes || isCloudOnly(stats)) continue;
          raw.push({
            path: normalizePath(full),
            scope: 'file',
            spec,
            kind: 'rule',
            priority,
            disk,
            freeable: stats.nlink > 1 ? 0 : disk,
            files: 1,
            newestMtime: stats.mtimeMs,
            maxPathLength: full.length,
            reasons: [],
          });
        }
        break;
      }
      case 'worktree': {
        for (const member of members) {
          const repo = member.repo;
          if (repo.kind !== 'worktree') continue;
          const row = index.get(repo.root);
          const reasons: Reason[] = [];
          const state = repo.git;
          let blocked = false;
          if (!state) {
            reasons.push({ kind: 'protección', text: 'No se pudo leer el estado de git del worktree.' });
            blocked = true;
          } else {
            const [subject, integrated] = state.branch
              ? [`La rama ${state.branch}`, 'integrada']
              : ['El commit suelto (HEAD separado)', 'integrado'];
            const target = state.defaultBranch ?? 'la rama principal';
            if (state.merged === 'sí') reasons.push({ kind: 'info', text: `${subject} ya está ${integrated} en ${target}.` });
            else if (state.merged === 'probable')
              reasons.push({ kind: 'riesgo', text: `${subject} parece ${integrated} por squash en ${target} (los archivos que tocó son idénticos).` });
            else if (state.merged === 'principal') {
              reasons.push({ kind: 'protección', text: `Está en la rama principal (${state.branch ?? target}): revisalo antes de quitarlo.` });
              blocked = true;
            } else {
              reasons.push({ kind: 'protección', text: `${subject} no está ${integrated} en ${target}.` });
              blocked = true;
            }
            if (state.dirtyFiles > 0) {
              reasons.push({ kind: 'protección', text: `Tiene ${countOf(state.dirtyFiles, 'archivo', 'archivos')} con cambios sin commitear.` });
              blocked = true;
            }
            if ((state.unpushed ?? 0) > 0 && state.merged !== 'sí') {
              reasons.push({ kind: 'protección', text: `Tiene ${state.unpushed} commits que no están en ningún remoto.` });
              blocked = true;
            }
            reasons.push(...state.errors.map((text) => ({ kind: 'info' as const, text: `git: ${text}` })));
          }
          const managedByOrca = /\\orca\\workspaces\\/i.test(repo.root);
          if (managedByOrca) {
            reasons.push({ kind: 'riesgo', text: 'Lo gestiona Orca: conviene quitarlo desde Orca para que su estado quede al día.' });
          }
          const what = blocked
            ? state?.merged === 'principal'
              ? 'Worktree en la rama principal'
              : 'Worktree con trabajo sin integrar'
            : spec.what;
          const spec2: RuleSpec = blocked
            ? { ...spec, what, action: 'conservar', risk: 'alto' }
            : state?.merged === 'probable' || managedByOrca
              ? { ...spec, risk: 'medio' }
              : spec;
          raw.push({
            path: repo.root,
            scope: 'dir',
            spec: spec2,
            kind: 'worktree',
            priority: 20,
            disk: row?.disk ?? 0,
            freeable: row?.freeable ?? 0,
            files: row?.files ?? 0,
            newestMtime: row?.newestMtime ?? null,
            maxPathLength: row?.maxPathLength ?? repo.root.length,
            activityRoot: repo.root,
            reasons: row ? reasons : [...reasons, { kind: 'info', text: 'Fuera del área escaneada: tamaño desconocido.' }],
            repo,
          });
        }
        break;
      }
      case 'evidence': {
        for (const dir of evidenceDirs.values()) {
          const row = index.get(dir.path);
          raw.push({
            path: dir.path,
            scope: 'dir',
            spec,
            kind: 'evidence',
            priority: 30,
            disk: row?.disk ?? 0,
            freeable: row?.freeable ?? 0,
            files: row?.files ?? 0,
            newestMtime: row?.newestMtime ?? null,
            maxPathLength: row?.maxPathLength ?? dir.path.length,
            reasons: [],
            forceGroup: dir.groupKey,
          });
        }
        break;
      }
      case 'unknown-root': {
        if (!isDriveRoot(snapshot.root)) break;
        for (const row of index.childrenOf(snapshot.root)) {
          const name = path.win32.basename(row.path).toLowerCase();
          if (KNOWN_ROOT_NAMES.has(name) || generic.has(pathKey(row.path)) || memberOf(row.path) || externalOwnerOf(row.path)) continue;
          fromRow(row, spec, 'unknown', 900, {
            reasons: [{ kind: 'protección', text: 'Ninguna regla la reconoce y ningún repo la nombra: revisala a mano antes de decidir.' }],
          });
        }
        break;
      }
    }
  }

  // Carpetas externas que nombran los repos.
  const externalRule: RuleSpec = {
    id: 'external-path',
    source: 'general',
    what: 'Carpeta externa que nombra el proyecto',
    regenerates: 'Desconocido: el proyecto la usa.',
    risk: 'alto',
    action: 'conservar',
    command: null,
    shell: 'cmd',
    note: 'Si es descartable, declarala en «discard» del .criba.yml con su condición (por ejemplo, copy_matches).',
    processes: [],
    tool: null,
    activityMatters: true,
    when: {},
    scope: 'cualquiera',
    groupKey: null,
    projectRoot: null,
  };
  for (const [groupKey, byFolder] of externals) {
    for (const external of byFolder.values()) {
      const row = index.get(external.path);
      raw.push({
        path: external.path,
        scope: 'dir',
        spec: { ...externalRule, what: external.what ?? externalRule.what },
        kind: 'external',
        priority: 40,
        disk: row?.disk ?? 0,
        freeable: row?.freeable ?? 0,
        files: row?.files ?? 0,
        newestMtime: row?.newestMtime ?? null,
        maxPathLength: row?.maxPathLength ?? external.path.length,
        reasons: [],
        forceGroup: (externalOwners.get(pathKey(external.path))?.size ?? 1) > 1 ? SYSTEM_GROUP : groupKey,
      });
    }
  }

  // Descartes declarados en .criba.yml.
  for (const [groupKey, project] of projectRules) {
    project.discard.forEach((discard, position) => {
      const spec: RuleSpec = {
        id: `criba.yml#discard[${position}]`,
        source: 'proyecto',
        what: discard.what ?? 'Declarado descartable en .criba.yml',
        regenerates: discard.regenerate ?? 'Según el .criba.yml del proyecto.',
        risk: Object.keys(discard.when).length > 0 ? 'bajo' : 'medio',
        action: discard.action,
        command: null,
        shell: 'cmd',
        note: null,
        processes: [],
        tool: null,
        activityMatters: true,
        when: discard.when,
        scope: 'cualquiera',
        groupKey,
        projectRoot: project.root,
      };
      for (const resolved of resolveForGroup(groupKey, discard.path)) {
        const rows = /[*?[{]/.test(resolved)
          ? index.rows.filter((row) => patternRelation(row.path, resolved) === 'inside' && pathKey(row.path) !== rootKey).filter(
              (row) => patternRelation(path.win32.dirname(row.path), resolved) !== 'inside',
            )
          : [index.get(resolved)].filter((row): row is DirStatRow => row !== undefined);
        for (const row of rows) fromRow(row, spec, 'discard', 10, { forceGroup: groupKey });
      }
    });
  }

  // ── Deduplicar: una ruta, un candidato (gana la prioridad más baja) ───────────
  raw.sort((a, b) => a.priority - b.priority);
  const unique = new Map<string, RawCandidate>();
  for (const item of raw) {
    const key = pathKey(item.path);
    const existing = unique.get(key);
    if (!existing) unique.set(key, item);
    else if (existing.kind === 'discard' || existing.kind === 'worktree') existing.reasons.push(...item.reasons);
  }
  // La evidencia anidada dentro de otra evidencia ya está cubierta por la de afuera.
  const evidenceKeys = [...unique.values()].filter((item) => item.kind === 'evidence').map((item) => pathKey(item.path));
  for (const [key, item] of unique) {
    if (item.kind === 'evidence' && evidenceKeys.some((other) => other !== key && insideKey(key, other))) unique.delete(key);
    // Lo chico no compensa el riesgo ni la revisión.
    else if (item.kind === 'rule' && item.disk < minCandidateBytes && item.scope !== 'file') unique.delete(key);
  }

  // ── Evaluación ───────────────────────────────────────────────────────────────
  step('Protecciones');
  const links = store.links(snapshot.id).map((link) => {
    const target = link.target ? normalizePath(path.win32.resolve(path.win32.dirname(link.path), link.target)) : null;
    return { path: link.path, key: pathKey(link.path), target, targetKey: target ? pathKey(target) : null };
  });
  const activityCache = new Map<string, number>();
  const projectActivity = (root: string): number => {
    const key = pathKey(root);
    const cached = activityCache.get(key);
    if (cached !== undefined) return cached;
    let newest = 0;
    for (const child of index.childrenOf(root)) {
      if (HEAVY_NAMES.has(path.win32.basename(child.path).toLowerCase())) continue;
      newest = Math.max(newest, child.newestMtime ?? 0);
    }
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (HEAVY_NAMES.has(entry.name.toLowerCase())) continue;
        const full = path.join(root, entry.name);
        if (entry.isDirectory() && index.get(full)) continue;
        try {
          newest = Math.max(newest, fs.lstatSync(full).mtimeMs);
        } catch {
          // sin acceso
        }
      }
    } catch {
      // sin acceso
    }
    const member = members.find((item) => item.key === key);
    newest = Math.max(newest, member?.repo.git?.lastCommitAt ?? 0);
    activityCache.set(key, newest);
    return newest;
  };

  const candidates: Candidate[] = [];
  for (const item of unique.values()) {
    if (!withinRoot(item.path) && item.kind !== 'worktree') continue;
    const spec = item.spec;
    const key = pathKey(item.path);
    const reasons: Reason[] = [...item.reasons];
    let risk: Risk = spec.risk;
    let action: Action = spec.action;
    let copyOrEvidence: string | null = null;
    let copyMatches: Candidate['copyMatches'];
    const groupKey = item.forceGroup ?? groupOf(item.path);
    const block = (text: string, kind: 'protección' | 'riesgo' = 'protección'): void => {
      reasons.push({ kind, text });
      risk = 'alto';
      action = 'conservar';
    };

    // Condiciones de la regla.
    const activityAt = Math.max(item.newestMtime ?? 0, item.activityRoot ? projectActivity(item.activityRoot) : 0);
    const failed: string[] = [];
    if (spec.when.inactiveDays !== undefined && activityAt > 0) {
      if (now - activityAt < spec.when.inactiveDays * DAY) {
        failed.push(`Actividad ${daysAgo(now, activityAt)} (${formatDate(activityAt)}); la regla pide ${spec.when.inactiveDays} días sin cambios.`);
      } else reasons.push({ kind: 'info', text: `Sin cambios desde ${formatDate(activityAt)}.` });
    }
    if (spec.when.olderThanDays !== undefined && item.newestMtime && now - item.newestMtime < spec.when.olderThanDays * DAY) {
      failed.push(`Modificado ${daysAgo(now, item.newestMtime)}; la regla pide más de ${spec.when.olderThanDays} días.`);
    }
    if (spec.when.branchMerged) {
      const merged = memberOf(item.path)?.repo.git?.merged;
      if (merged !== 'sí' && merged !== 'probable') failed.push('La rama del worktree no está integrada.');
    }
    if (spec.when.copyMatches && spec.projectRoot) {
      const sourcePattern = resolvePattern(spec.when.copyMatches.source, spec.projectRoot, env);
      const copyPattern = resolvePattern(spec.when.copyMatches.copy, spec.projectRoot, env);
      if (!sourcePattern || !copyPattern) failed.push('copy_matches usa una variable que no existe.');
      else {
        const check = await checkCopyMatches(sourcePattern, copyPattern);
        copyMatches = { source: sourcePattern, copy: copyPattern };
        if (check.ok) {
          copyOrEvidence = check.detail;
          reasons.push({ kind: 'info', text: check.detail });
        } else failed.push(check.detail);
      }
    }
    if (failed.length > 0) {
      for (const text of failed) reasons.push({ kind: 'condición', text });
      action = 'conservar';
      risk = maxRisk(risk, 'medio');
      if (item.kind === 'rule' && item.disk < minListBytes) continue;
    }

    // Evidencia.
    if (item.kind === 'evidence') {
      copyOrEvidence = 'evidencia';
      reasons.push({ kind: 'protección', text: 'Evidencia del proyecto: no se borra sin tu aprobación explícita.' });
    } else {
      for (const evidence of evidencePatterns) {
        const relation = existingRelation(item.path, evidence.pattern);
        if (!relation) continue;
        copyOrEvidence = 'evidencia';
        block(relation === 'inside' ? `Está dentro de la evidencia ${evidence.label}.` : `Contiene evidencia: ${evidence.label}.`);
        break;
      }
    }

    // Lo que el .criba.yml protege.
    const project = projectRules.get(groupKey);
    if (project) {
      for (const pattern of project.keep) {
        if (resolveForGroup(groupKey, pattern).some((resolved) => existingRelation(item.path, resolved))) {
          block(`El .criba.yml dice conservar «${pattern}».`);
          break;
        }
      }
      for (const pattern of project.sharedTools) {
        if (resolveForGroup(groupKey, pattern).some((resolved) => existingRelation(item.path, resolved))) {
          block(`Herramienta compartida declarada en el .criba.yml («${pattern}»).`);
          break;
        }
      }
    }

    // Referencias desde scripts, configuración y entorno. Para «old-entries» solo cuentan las
    // que apuntan a una de las entradas que se borrarían, no a la carpeta (TEMP apunta a Temp).
    const targets = item.scope === 'old-entries' ? (item.entries ?? []).map((entry) => pathKey(entry)) : [key];
    const touching = references.filter(
      (reference) =>
        targets.some((target) => insideKey(reference.key, target)) && !(reference.sourceKey && insideKey(reference.sourceKey, key)),
    );
    if (touching.length > 0) {
      const declared = spec.source === 'proyecto';
      const ownGroup = touching.filter((reference) => declared && reference.groupKey === spec.groupKey);
      // Una variable o configuración que apunta a una caché con comando oficial no impide limpiarla.
      const configured = touching.filter(
        (reference) => spec.command !== null && reference.kind !== 'archivo' && reference.key === key && !ownGroup.includes(reference),
      );
      const isWeak = (reference: TaggedReference): boolean => {
        if (reference.kind !== 'archivo') return false;
        const name = path.win32.basename(reference.source).toLowerCase();
        if (name === 'claude.md' || name === 'agents.md') return false;
        if (/\.(md|txt)$/.test(name)) return true;
        return evidencePatterns.some((evidence) => patternRelation(reference.source, evidence.pattern) === 'inside');
      };
      const rest = touching.filter((reference) => !ownGroup.includes(reference) && !configured.includes(reference));
      const weak = rest.filter(isWeak);
      const strong = rest.filter((reference) => !isWeak(reference));
      const describe = (reference: TaggedReference): string =>
        reference.line !== null ? `${reference.source}:${reference.line}` : reference.source;
      const summary = (list: TaggedReference[]): string => {
        const unique = [...new Set(list.map(describe))];
        return unique.slice(0, 3).join(', ') + (unique.length > 3 ? ` y ${unique.length - 3} más` : '');
      };
      if (ownGroup.length > 0) reasons.push({ kind: 'info', text: `La nombra ${summary(ownGroup)}; el .criba.yml la declara descartable.` });
      if (configured.length > 0) {
        reasons.push({ kind: 'info', text: `La configura ${summary(configured)}; se limpia con el comando oficial sin romper esa configuración.` });
      }
      if (strong.length > 0) block(`La nombra ${summary(strong)}.`);
      else if (weak.length > 0) {
        reasons.push({ kind: 'riesgo', text: `Se menciona en documentación o en evidencia: ${summary(weak)}. Revisá que no se use.` });
        risk = maxRisk(risk, 'medio');
      }
    }

    // Junctions y symlinks que apuntan adentro desde afuera.
    const inbound = links.filter((link) => link.targetKey && insideKey(link.targetKey, key) && !insideKey(link.key, key));
    if (inbound.length > 0) {
      block(
        `Es destino de ${inbound.length === 1 ? 'la junction' : `${inbound.length} enlaces, entre ellos`} ${inbound[0]?.path}: borrarla los rompe.`,
      );
    }
    const outbound = links.filter((link) => insideKey(link.key, key) && link.targetKey && !insideKey(link.targetKey, key));
    if (outbound.length > 0) {
      reasons.push({
        kind: 'info',
        text:
          spec.command && item.kind !== 'worktree'
            ? `Contiene ${countOf(outbound.length, 'enlace', 'enlaces')} hacia afuera.`
            : `Contiene ${countOf(outbound.length, 'enlace', 'enlaces')} hacia afuera; ${outbound.length === 1 ? 'se quita' : 'se quitan'} sin tocar su destino.`,
      });
    }

    // Herramientas adentro, aunque el nombre no lo diga.
    if (spec.activityMatters || item.kind === 'external' || item.kind === 'unknown') {
      const nearby = new Set(index.descendants(item.path, 2).map((row) => row.path));
      try {
        for (const entry of fs.readdirSync(item.path, { withFileTypes: true })) {
          if (entry.isDirectory()) nearby.add(path.join(item.path, entry.name));
        }
      } catch {
        // sin acceso: solo lo que tiene la foto
      }
      const tools = findTools(item.path, [...nearby], 80).filter((tool) => tool.tool !== spec.tool);
      if (tools.length > 0) {
        const list = tools.slice(0, 3).map((tool) => `${tool.tool} en ${tool.path}`);
        block(`Contiene ${list.join('; ')}${tools.length > 3 ? ` y ${tools.length - 3} más` : ''}.`);
      }
    }

    // Actividad reciente y sesiones de agentes.
    if (spec.activityMatters && activityAt > 0 && now - activityAt < recentMs && action !== 'conservar') {
      block(`Actividad reciente: ${daysAgo(now, activityAt)} (${formatDate(activityAt)}).`, 'riesgo');
    }
    const member = memberOf(item.path);
    if (member && spec.activityMatters) {
      const agents = agentInfoFor(member.repo.root, activity);
      const last = Math.max(agents.claude?.lastActivity ?? 0, agents.codex?.lastActivity ?? 0);
      if (last > 0 && now - last < recentMs) {
        const who = (agents.claude?.lastActivity ?? 0) >= (agents.codex?.lastActivity ?? 0) ? 'Claude Code' : 'Codex';
        block(`Sesión de ${who} en ${member.repo.root} ${daysAgo(now, last)}.`, 'riesgo');
      }
    }

    // Datos útiles.
    const oneDrive = [env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial].find((cloud) => cloud && insideKey(key, pathKey(cloud)));
    if (oneDrive) reasons.push({ kind: 'info', text: 'Está en OneDrive: borrarlo también lo borra de la nube (queda en la papelera de OneDrive).' });
    if (item.maxPathLength > 260) reasons.push({ kind: 'info', text: `Tiene rutas de hasta ${item.maxPathLength} caracteres; el borrado las soporta.` });
    if (item.disk > 0 && item.freeable < item.disk * 0.8) {
      reasons.push({ kind: 'info', text: `${formatBytes(item.disk - item.freeable)} son enlaces duros: borrar no libera ese espacio.` });
    }
    if (risk === 'alto' && action !== 'conservar') action = 'conservar';

    candidates.push({
      id: candidateId(item.path, spec.id),
      path: item.path,
      scope: item.scope,
      groupKey,
      ruleId: spec.id,
      ruleSource: spec.source,
      what: spec.what,
      regenerates: spec.regenerates,
      risk,
      action,
      copyOrEvidence,
      reasons,
      disk: item.disk,
      freeable: item.freeable,
      files: item.files,
      newestMtime: item.newestMtime,
      maxPathLength: item.maxPathLength,
      command: spec.command ? spec.command.replaceAll('{path}', item.path) : null,
      shell: spec.shell,
      note: spec.note,
      processes: spec.processes,
      ...(item.entries ? { entries: item.entries } : {}),
      activityMatters: spec.activityMatters,
      ...(copyMatches ? { copyMatches } : {}),
    });
  }

  // ── Grupos ───────────────────────────────────────────────────────────────────
  const groups: GroupSummary[] = repoGroups.map((group) => summarizeGroup(group, projectRules.get(group.key), externals.get(group.key), activity));
  groups.push({
    key: SYSTEM_GROUP,
    kind: 'sistema',
    title: 'Sistema y usuario',
    root: null,
    members: [],
    agents: { claude: false, codex: false, claudeLastActivity: null, codexLastActivity: null, evidence: [] },
    rulesFile: null,
    rulesErrors: [],
    externalPaths: [],
  });
  const freeableOf = (groupKey: string): number =>
    candidates.filter((candidate) => candidate.groupKey === groupKey && candidate.action !== 'conservar').reduce((sum, c) => sum + c.freeable, 0);
  groups.sort((a, b) => (a.kind === 'sistema' ? 1 : b.kind === 'sistema' ? -1 : freeableOf(b.key) - freeableOf(a.key)));
  const groupOrder = new Map(groups.map((group, position) => [group.key, position]));
  candidates.sort(
    (a, b) =>
      (groupOrder.get(a.groupKey) ?? 999) - (groupOrder.get(b.groupKey) ?? 999) ||
      Number(a.action === 'conservar') - Number(b.action === 'conservar') ||
      b.freeable - a.freeable,
  );

  return {
    id: null,
    snapshotId: snapshot.id,
    root: snapshot.root,
    createdAt: now,
    groups,
    candidates,
    warnings,
    stats: {
      references: references.length,
      filesRead,
      skippedCloud,
      repos: members.length,
      durationMs: Date.now() - started,
    },
  };
}

function summarizeGroup(
  group: RepoGroup,
  project: ProjectRules | undefined,
  externals: Map<string, ExternalPath> | undefined,
  activity: readonly AgentActivity[],
): GroupSummary {
  const root = group.main?.root ?? group.members[0]?.root ?? null;
  let claudeLast = 0;
  let codexLast = 0;
  const evidence: string[] = [];
  let claude = false;
  let codex = false;
  let claudeFiles = 0;
  let agentsFiles = 0;
  for (const member of group.members) {
    if (fs.existsSync(path.join(member.root, 'CLAUDE.md'))) {
      claude = true;
      claudeFiles++;
    }
    if (fs.existsSync(path.join(member.root, 'AGENTS.md'))) {
      codex = true;
      agentsFiles++;
    }
    const info = agentInfoFor(member.root, activity);
    if (info.claude) {
      claude = true;
      claudeLast = Math.max(claudeLast, info.claude.lastActivity);
    }
    if (info.codex) {
      codex = true;
      codexLast = Math.max(codexLast, info.codex.lastActivity);
    }
  }
  const where = (count: number): string => (count === 1 ? 'en 1 raíz' : `en ${count} raíces (repo y worktrees)`);
  if (claudeFiles > 0) evidence.push(`CLAUDE.md ${where(claudeFiles)}`);
  if (agentsFiles > 0) evidence.push(`AGENTS.md ${where(agentsFiles)}`);
  if (claudeLast > 0) evidence.push(`sesiones de Claude Code (última ${formatDate(claudeLast)})`);
  if (codexLast > 0) evidence.push(`sesiones de Codex (última ${formatDate(codexLast)})`);
  return {
    key: group.key,
    kind: 'repo',
    title: group.name,
    root,
    members: group.members.map((member) => ({
      root: member.root,
      kind: member.kind,
      branch: member.git?.branch ?? null,
      merged: member.git?.merged ?? null,
      dirtyFiles: member.git?.dirtyFiles ?? null,
      unpushed: member.git?.unpushed ?? null,
      lastCommitAt: member.git?.lastCommitAt ?? null,
      outsideScan: member.outsideScan,
      missing: member.missing,
      gitErrors: member.git?.errors ?? [],
    })),
    agents: {
      claude,
      codex,
      claudeLastActivity: claudeLast || null,
      codexLastActivity: codexLast || null,
      evidence,
    },
    rulesFile: project?.file ?? null,
    rulesErrors: project?.errors ?? [],
    externalPaths: [...(externals?.values() ?? [])],
  };
}

/** Suma lo liberable sin contar dos veces candidatos anidados. */
export function totalFreeable(candidates: readonly Candidate[]): number {
  const sorted = [...candidates].sort((a, b) => a.path.length - b.path.length);
  const counted: string[] = [];
  let total = 0;
  for (const candidate of sorted) {
    const key = pathKey(candidate.path);
    if (counted.some((parent) => insideKey(key, parent))) continue;
    counted.push(key);
    total += candidate.freeable;
  }
  return total;
}
