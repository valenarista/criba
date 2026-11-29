// Fotos del disco en SQLite local (node:sqlite). Las rutas se guardan una sola vez como
// árbol (id, padre, nombre) y se comparten entre fotos, para que la base ocupe poco.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Analysis } from '../classify/types.ts';
import type { SystemFile } from '../scan/volume.ts';
import type { DirRecord, GitMarkerRecord, LargeFileRecord, LinkRecord, ScanErrorRecord, ScanSink } from '../scan/types.ts';
import { childPath, normalizePath, splitComponents } from '../util/paths.ts';

export function dataDir(): string {
  const override = process.env.CRIBA_HOME;
  if (override) return normalizePath(override);
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'criba');
}

export function defaultDbFile(): string {
  return path.join(dataDir(), 'criba.db');
}

const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE paths (
    id INTEGER PRIMARY KEY,
    parent_id INTEGER NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    UNIQUE (parent_id, name)
  );
  CREATE TABLE snapshots (
    id INTEGER PRIMARY KEY,
    root TEXT NOT NULL,
    root_path_id INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    status TEXT NOT NULL,
    min_dir_bytes INTEGER NOT NULL,
    min_file_bytes INTEGER NOT NULL,
    volume_total INTEGER,
    volume_free INTEGER,
    logical INTEGER,
    disk INTEGER,
    freeable INTEGER,
    hardlinked INTEGER,
    files INTEGER,
    dirs INTEGER,
    links INTEGER,
    errors INTEGER,
    system_json TEXT,
    options_json TEXT
  );
  CREATE TABLE dir_stats (
    snapshot_id INTEGER NOT NULL,
    path_id INTEGER NOT NULL,
    depth INTEGER NOT NULL,
    logical INTEGER NOT NULL,
    disk INTEGER NOT NULL,
    freeable INTEGER NOT NULL,
    files INTEGER NOT NULL,
    dirs INTEGER NOT NULL,
    hardlinked INTEGER NOT NULL,
    newest_mtime INTEGER,
    max_path_len INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    flags INTEGER NOT NULL,
    PRIMARY KEY (snapshot_id, path_id)
  ) WITHOUT ROWID;
  CREATE TABLE large_files (
    snapshot_id INTEGER NOT NULL,
    path_id INTEGER NOT NULL,
    logical INTEGER NOT NULL,
    disk INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    nlink INTEGER NOT NULL,
    PRIMARY KEY (snapshot_id, path_id)
  ) WITHOUT ROWID;
  CREATE TABLE links (
    snapshot_id INTEGER NOT NULL,
    path_id INTEGER NOT NULL,
    target TEXT,
    PRIMARY KEY (snapshot_id, path_id)
  ) WITHOUT ROWID;
  CREATE TABLE git_markers (
    snapshot_id INTEGER NOT NULL,
    path_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    gitdir TEXT,
    PRIMARY KEY (snapshot_id, path_id, kind)
  ) WITHOUT ROWID;
  CREATE TABLE scan_errors (
    snapshot_id INTEGER NOT NULL,
    path TEXT NOT NULL,
    op TEXT NOT NULL,
    code TEXT NOT NULL
  );
  CREATE INDEX scan_errors_snapshot ON scan_errors (snapshot_id);
  `,
  `
  CREATE TABLE analyses (
    id INTEGER PRIMARY KEY,
    snapshot_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    data_json TEXT NOT NULL
  );
  CREATE TABLE candidates (
    analysis_id INTEGER NOT NULL,
    cid TEXT NOT NULL,
    path TEXT NOT NULL,
    group_key TEXT NOT NULL,
    risk TEXT NOT NULL,
    action TEXT NOT NULL,
    freeable INTEGER NOT NULL,
    data_json TEXT NOT NULL,
    PRIMARY KEY (analysis_id, cid)
  ) WITHOUT ROWID;
  `,
  `
  CREATE TABLE handoffs (
    lote TEXT PRIMARY KEY,
    analysis_id INTEGER NOT NULL,
    group_key TEXT NOT NULL,
    repo_root TEXT,
    agent TEXT,
    created_at INTEGER NOT NULL,
    file TEXT,
    items_json TEXT NOT NULL
  );
  CREATE TABLE verdicts (
    lote TEXT NOT NULL,
    cid TEXT NOT NULL,
    path TEXT NOT NULL,
    verdict TEXT NOT NULL,
    reason TEXT NOT NULL,
    checks_json TEXT,
    imported_at INTEGER NOT NULL,
    source TEXT,
    PRIMARY KEY (lote, cid)
  ) WITHOUT ROWID;
  CREATE INDEX verdicts_cid ON verdicts (cid, imported_at);
  `,
];

export type Verdict = 'borrar' | 'conservar' | 'dudoso';

export interface HandoffRow {
  lote: string;
  analysisId: number;
  groupKey: string;
  repoRoot: string | null;
  agent: string | null;
  createdAt: number;
  file: string | null;
  items: Array<{ id: string; path: string }>;
}

export interface VerdictRow {
  lote: string;
  cid: string;
  path: string;
  verdict: Verdict;
  reason: string;
  checks: string[];
  importedAt: number;
  source: string | null;
}

export type SnapshotStatus = 'running' | 'complete' | 'aborted' | 'failed';

export interface SnapshotSystemInfo {
  isVolumeRoot: boolean;
  systemFiles: SystemFile[];
}

export interface SnapshotRow {
  id: number;
  root: string;
  rootPathId: number;
  startedAt: number;
  finishedAt: number | null;
  status: SnapshotStatus;
  minDirBytes: number;
  minFileBytes: number;
  volumeTotal: number | null;
  volumeFree: number | null;
  logical: number;
  disk: number;
  freeable: number;
  hardlinked: number;
  files: number;
  dirs: number;
  links: number;
  errors: number;
  system: SnapshotSystemInfo | null;
  options: Record<string, unknown> | null;
}

export interface DirStatRow {
  pathId: number;
  parentId: number;
  path: string;
  depth: number;
  logical: number;
  disk: number;
  freeable: number;
  files: number;
  dirs: number;
  hardlinked: number;
  newestMtime: number | null;
  maxPathLength: number;
  errors: number;
  flags: number;
}

export interface LargeFileRow {
  path: string;
  logical: number;
  disk: number;
  mtime: number;
  nlink: number;
}

export interface LinkRow {
  path: string;
  target: string | null;
}

export interface GitMarkerRow {
  path: string;
  kind: 'dir' | 'file';
  gitdir: string | null;
}

export interface ErrorSummaryRow {
  path: string;
  op: string;
  code: string;
}

type Row = Record<string, unknown>;

function num(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function numOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function parseJson<T>(value: unknown): T | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  return JSON.parse(value) as T;
}

export interface FinishSnapshotData {
  status: SnapshotStatus;
  volumeTotal: number | null;
  volumeFree: number | null;
  logical: number;
  disk: number;
  freeable: number;
  hardlinked: number;
  files: number;
  dirs: number;
  links: number;
  errors: number;
  system: SnapshotSystemInfo | null;
}

export class Store {
  readonly db: DatabaseSync;
  readonly file: string;
  private readonly pathIds = new Map<string, number>();
  private readonly pathNames = new Map<number, string>();
  private readonly selectPathId: StatementSync;
  private readonly insertPath: StatementSync;
  private readonly selectPathRow: StatementSync;

  private constructor(file: string) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.migrate();
    this.selectPathId = this.db.prepare('SELECT id FROM paths WHERE parent_id = ? AND name = ?');
    this.insertPath = this.db.prepare('INSERT INTO paths (parent_id, name) VALUES (?, ?) RETURNING id');
    this.selectPathRow = this.db.prepare('SELECT parent_id, name FROM paths WHERE id = ?');
  }

  static open(file: string = defaultDbFile()): Store {
    return new Store(file);
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as Row | undefined;
    let version = num(row?.user_version);
    while (version < MIGRATIONS.length) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[version] as string);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      });
      version++;
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Devuelve el id de la ruta, creando los componentes que falten. */
  internPath(fullPath: string): number {
    const parts = splitComponents(fullPath);
    let parentId = 0;
    let key = '';
    for (const part of parts) {
      key = key ? `${key}\\${part.toLowerCase()}` : part.toLowerCase();
      const cached = this.pathIds.get(key);
      if (cached !== undefined) {
        parentId = cached;
        continue;
      }
      const existing = this.selectPathId.get(parentId, part) as Row | undefined;
      const id = existing ? num(existing.id) : num((this.insertPath.get(parentId, part) as Row).id);
      this.pathIds.set(key, id);
      parentId = id;
    }
    return parentId;
  }

  /** Como internPath, pero sin crear nada: undefined si la ruta nunca se guardó. */
  findPathId(fullPath: string): number | undefined {
    let parentId = 0;
    for (const part of splitComponents(fullPath)) {
      const row = this.selectPathId.get(parentId, part) as Row | undefined;
      if (!row) return undefined;
      parentId = num(row.id);
    }
    return parentId === 0 ? undefined : parentId;
  }

  resolvePath(id: number): string {
    const cached = this.pathNames.get(id);
    if (cached !== undefined) return cached;
    const row = this.selectPathRow.get(id) as Row | undefined;
    if (!row) throw new Error(`Ruta desconocida (id ${id})`);
    const parentId = num(row.parent_id);
    const name = String(row.name);
    const resolved = parentId === 0 ? `${name}\\` : childPath(this.resolvePath(parentId), name);
    this.pathNames.set(id, resolved);
    return resolved;
  }

  parentOf(id: number): number {
    const row = this.selectPathRow.get(id) as Row | undefined;
    return row ? num(row.parent_id) : 0;
  }

  beginSnapshot(root: string, minDirBytes: number, minFileBytes: number, options: Record<string, unknown>): number {
    const normalized = normalizePath(root);
    const rootPathId = this.internPath(normalized);
    const row = this.db
      .prepare(
        `INSERT INTO snapshots (root, root_path_id, started_at, status, min_dir_bytes, min_file_bytes, options_json)
         VALUES (?, ?, ?, 'running', ?, ?, ?) RETURNING id`,
      )
      .get(normalized, rootPathId, Date.now(), minDirBytes, minFileBytes, JSON.stringify(options)) as Row;
    return num(row.id);
  }

  finishSnapshot(id: number, data: FinishSnapshotData): void {
    this.db
      .prepare(
        `UPDATE snapshots SET finished_at = ?, status = ?, volume_total = ?, volume_free = ?, logical = ?, disk = ?,
           freeable = ?, hardlinked = ?, files = ?, dirs = ?, links = ?, errors = ?, system_json = ?
         WHERE id = ?`,
      )
      .run(
        Date.now(),
        data.status,
        data.volumeTotal,
        data.volumeFree,
        data.logical,
        data.disk,
        data.freeable,
        data.hardlinked,
        data.files,
        data.dirs,
        data.links,
        data.errors,
        data.system ? JSON.stringify(data.system) : null,
        id,
      );
  }

  private toSnapshot(row: Row): SnapshotRow {
    return {
      id: num(row.id),
      root: String(row.root),
      rootPathId: num(row.root_path_id),
      startedAt: num(row.started_at),
      finishedAt: numOrNull(row.finished_at),
      status: String(row.status) as SnapshotStatus,
      minDirBytes: num(row.min_dir_bytes),
      minFileBytes: num(row.min_file_bytes),
      volumeTotal: numOrNull(row.volume_total),
      volumeFree: numOrNull(row.volume_free),
      logical: num(row.logical),
      disk: num(row.disk),
      freeable: num(row.freeable),
      hardlinked: num(row.hardlinked),
      files: num(row.files),
      dirs: num(row.dirs),
      links: num(row.links),
      errors: num(row.errors),
      system: parseJson<SnapshotSystemInfo>(row.system_json),
      options: parseJson<Record<string, unknown>>(row.options_json),
    };
  }

  listSnapshots(): SnapshotRow[] {
    return (this.db.prepare('SELECT * FROM snapshots ORDER BY id').all() as Row[]).map((row) => this.toSnapshot(row));
  }

  getSnapshot(id: number): SnapshotRow | undefined {
    const row = this.db.prepare('SELECT * FROM snapshots WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toSnapshot(row) : undefined;
  }

  latestComplete(root?: string): SnapshotRow | undefined {
    const row = (
      root
        ? this.db
            .prepare(`SELECT * FROM snapshots WHERE status = 'complete' AND root = ? COLLATE NOCASE ORDER BY id DESC LIMIT 1`)
            .get(normalizePath(root))
        : this.db.prepare(`SELECT * FROM snapshots WHERE status = 'complete' ORDER BY id DESC LIMIT 1`).get()
    ) as Row | undefined;
    return row ? this.toSnapshot(row) : undefined;
  }

  previousComplete(snapshot: SnapshotRow): SnapshotRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM snapshots WHERE status = 'complete' AND root = ? COLLATE NOCASE AND id < ? ORDER BY id DESC LIMIT 1`,
      )
      .get(snapshot.root, snapshot.id) as Row | undefined;
    return row ? this.toSnapshot(row) : undefined;
  }

  private toDirStat(row: Row): DirStatRow {
    const pathId = num(row.path_id);
    return {
      pathId,
      parentId: num(row.parent_id),
      path: this.resolvePath(pathId),
      depth: num(row.depth),
      logical: num(row.logical),
      disk: num(row.disk),
      freeable: num(row.freeable),
      files: num(row.files),
      dirs: num(row.dirs),
      hardlinked: num(row.hardlinked),
      newestMtime: numOrNull(row.newest_mtime),
      maxPathLength: num(row.max_path_len),
      errors: num(row.errors),
      flags: num(row.flags),
    };
  }

  dirStats(snapshotId: number): DirStatRow[] {
    const rows = this.db
      .prepare(
        `SELECT d.*, p.parent_id FROM dir_stats d JOIN paths p ON p.id = d.path_id WHERE d.snapshot_id = ?`,
      )
      .all(snapshotId) as Row[];
    return rows.map((row) => this.toDirStat(row));
  }

  dirStat(snapshotId: number, fullPath: string): DirStatRow | undefined {
    const pathId = this.findPathId(fullPath);
    if (pathId === undefined) return undefined;
    const row = this.db
      .prepare(
        `SELECT d.*, p.parent_id FROM dir_stats d JOIN paths p ON p.id = d.path_id WHERE d.snapshot_id = ? AND d.path_id = ?`,
      )
      .get(snapshotId, pathId) as Row | undefined;
    return row ? this.toDirStat(row) : undefined;
  }

  childDirs(snapshotId: number, parentPathId: number, limit = 1000): DirStatRow[] {
    const rows = this.db
      .prepare(
        `SELECT d.*, p.parent_id FROM dir_stats d JOIN paths p ON p.id = d.path_id
         WHERE d.snapshot_id = ? AND p.parent_id = ? ORDER BY d.disk DESC LIMIT ?`,
      )
      .all(snapshotId, parentPathId, limit) as Row[];
    return rows.map((row) => this.toDirStat(row));
  }

  largeFiles(snapshotId: number, limit = 1000): LargeFileRow[] {
    const rows = this.db
      .prepare('SELECT * FROM large_files WHERE snapshot_id = ? ORDER BY disk DESC LIMIT ?')
      .all(snapshotId, limit) as Row[];
    return rows.map((row) => ({
      path: this.resolvePath(num(row.path_id)),
      logical: num(row.logical),
      disk: num(row.disk),
      mtime: num(row.mtime),
      nlink: num(row.nlink),
    }));
  }

  links(snapshotId: number): LinkRow[] {
    const rows = this.db.prepare('SELECT * FROM links WHERE snapshot_id = ?').all(snapshotId) as Row[];
    return rows.map((row) => ({
      path: this.resolvePath(num(row.path_id)),
      target: row.target === null ? null : String(row.target),
    }));
  }

  gitMarkers(snapshotId: number): GitMarkerRow[] {
    const rows = this.db.prepare('SELECT * FROM git_markers WHERE snapshot_id = ?').all(snapshotId) as Row[];
    return rows.map((row) => ({
      path: this.resolvePath(num(row.path_id)),
      kind: String(row.kind) as 'dir' | 'file',
      gitdir: row.gitdir === null ? null : String(row.gitdir),
    }));
  }

  errors(snapshotId: number, limit = 1000): ErrorSummaryRow[] {
    const rows = this.db
      .prepare('SELECT path, op, code FROM scan_errors WHERE snapshot_id = ? ORDER BY path LIMIT ?')
      .all(snapshotId, limit) as Row[];
    return rows.map((row) => ({ path: String(row.path), op: String(row.op), code: String(row.code) }));
  }

  saveAnalysis(analysis: Analysis): number {
    return this.transaction(() => {
      const { candidates, ...rest } = analysis;
      const row = this.db
        .prepare('INSERT INTO analyses (snapshot_id, created_at, data_json) VALUES (?, ?, ?) RETURNING id')
        .get(analysis.snapshotId, analysis.createdAt, JSON.stringify({ ...rest, id: null })) as Row;
      const id = num(row.id);
      const insert = this.db.prepare(
        'INSERT OR REPLACE INTO candidates (analysis_id, cid, path, group_key, risk, action, freeable, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const candidate of candidates) {
        insert.run(id, candidate.id, candidate.path, candidate.groupKey, candidate.risk, candidate.action, candidate.freeable, JSON.stringify(candidate));
      }
      return id;
    });
  }

  getAnalysis(id: number): Analysis | undefined {
    const row = this.db.prepare('SELECT * FROM analyses WHERE id = ?').get(id) as Row | undefined;
    if (!row) return undefined;
    const data = JSON.parse(String(row.data_json)) as Omit<Analysis, 'candidates'>;
    const candidates = (this.db.prepare('SELECT data_json FROM candidates WHERE analysis_id = ?').all(id) as Row[]).map(
      (candidate) => JSON.parse(String(candidate.data_json)) as Analysis['candidates'][number],
    );
    const order = new Map(data.groups.map((group, position) => [group.key, position]));
    candidates.sort(
      (a, b) =>
        (order.get(a.groupKey) ?? 999) - (order.get(b.groupKey) ?? 999) ||
        Number(a.action === 'conservar') - Number(b.action === 'conservar') ||
        b.freeable - a.freeable,
    );
    return { ...data, id, candidates };
  }

  latestAnalysis(snapshotId?: number): Analysis | undefined {
    const row = (
      snapshotId === undefined
        ? this.db.prepare('SELECT id FROM analyses ORDER BY id DESC LIMIT 1').get()
        : this.db.prepare('SELECT id FROM analyses WHERE snapshot_id = ? ORDER BY id DESC LIMIT 1').get(snapshotId)
    ) as Row | undefined;
    return row ? this.getAnalysis(num(row.id)) : undefined;
  }

  saveHandoff(handoff: HandoffRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO handoffs (lote, analysis_id, group_key, repo_root, agent, created_at, file, items_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        handoff.lote,
        handoff.analysisId,
        handoff.groupKey,
        handoff.repoRoot,
        handoff.agent,
        handoff.createdAt,
        handoff.file,
        JSON.stringify(handoff.items),
      );
  }

  private toHandoff(row: Row): HandoffRow {
    return {
      lote: String(row.lote),
      analysisId: num(row.analysis_id),
      groupKey: String(row.group_key),
      repoRoot: row.repo_root === null ? null : String(row.repo_root),
      agent: row.agent === null ? null : String(row.agent),
      createdAt: num(row.created_at),
      file: row.file === null ? null : String(row.file),
      items: JSON.parse(String(row.items_json)) as HandoffRow['items'],
    };
  }

  getHandoff(lote: string): HandoffRow | undefined {
    const row = this.db.prepare('SELECT * FROM handoffs WHERE lote = ?').get(lote) as Row | undefined;
    return row ? this.toHandoff(row) : undefined;
  }

  listHandoffs(): HandoffRow[] {
    return (this.db.prepare('SELECT * FROM handoffs ORDER BY created_at DESC').all() as Row[]).map((row) => this.toHandoff(row));
  }

  saveVerdicts(verdicts: VerdictRow[]): void {
    this.transaction(() => {
      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO verdicts (lote, cid, path, verdict, reason, checks_json, imported_at, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const verdict of verdicts) {
        insert.run(
          verdict.lote,
          verdict.cid,
          verdict.path,
          verdict.verdict,
          verdict.reason,
          JSON.stringify(verdict.checks),
          verdict.importedAt,
          verdict.source,
        );
      }
    });
  }

  private toVerdict(row: Row): VerdictRow {
    return {
      lote: String(row.lote),
      cid: String(row.cid),
      path: String(row.path),
      verdict: String(row.verdict) as Verdict,
      reason: String(row.reason),
      checks: parseJson<string[]>(row.checks_json) ?? [],
      importedAt: num(row.imported_at),
      source: row.source === null ? null : String(row.source),
    };
  }

  verdictsFor(lote: string): VerdictRow[] {
    return (this.db.prepare('SELECT * FROM verdicts WHERE lote = ?').all(lote) as Row[]).map((row) => this.toVerdict(row));
  }

  /** Último veredicto importado para un candidato (los ids son estables entre análisis). */
  latestVerdict(cid: string): VerdictRow | undefined {
    const row = this.db.prepare('SELECT * FROM verdicts WHERE cid = ? ORDER BY imported_at DESC LIMIT 1').get(cid) as Row | undefined;
    return row ? this.toVerdict(row) : undefined;
  }

  deleteSnapshot(id: number): void {
    this.transaction(() => {
      for (const table of ['dir_stats', 'large_files', 'links', 'git_markers', 'scan_errors']) {
        this.db.prepare(`DELETE FROM ${table} WHERE snapshot_id = ?`).run(id);
      }
      this.db.prepare('DELETE FROM candidates WHERE analysis_id IN (SELECT id FROM analyses WHERE snapshot_id = ?)').run(id);
      this.db.prepare('DELETE FROM analyses WHERE snapshot_id = ?').run(id);
      this.db.prepare('DELETE FROM snapshots WHERE id = ?').run(id);
    });
  }
}

/** Sink del escáner que escribe en la base por lotes, dentro de transacciones. */
export class SnapshotSink implements ScanSink {
  private readonly store: Store;
  private readonly snapshotId: number;
  private readonly batchSize: number;
  private pending = 0;
  private inTransaction = false;
  private readonly insertDir: StatementSync;
  private readonly insertLargeFile: StatementSync;
  private readonly insertLink: StatementSync;
  private readonly insertGitMarker: StatementSync;
  private readonly insertError: StatementSync;

  constructor(store: Store, snapshotId: number, batchSize = 5000) {
    this.store = store;
    this.snapshotId = snapshotId;
    this.batchSize = batchSize;
    const db = store.db;
    this.insertDir = db.prepare(
      `INSERT OR REPLACE INTO dir_stats (snapshot_id, path_id, depth, logical, disk, freeable, files, dirs, hardlinked,
         newest_mtime, max_path_len, errors, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertLargeFile = db.prepare(
      'INSERT OR REPLACE INTO large_files (snapshot_id, path_id, logical, disk, mtime, nlink) VALUES (?, ?, ?, ?, ?, ?)',
    );
    this.insertLink = db.prepare('INSERT OR REPLACE INTO links (snapshot_id, path_id, target) VALUES (?, ?, ?)');
    this.insertGitMarker = db.prepare(
      'INSERT OR REPLACE INTO git_markers (snapshot_id, path_id, kind, gitdir) VALUES (?, ?, ?, ?)',
    );
    this.insertError = db.prepare('INSERT INTO scan_errors (snapshot_id, path, op, code) VALUES (?, ?, ?, ?)');
  }

  private tick(): void {
    if (!this.inTransaction) {
      this.store.db.exec('BEGIN');
      this.inTransaction = true;
    }
    this.pending++;
    if (this.pending >= this.batchSize) this.flush();
  }

  flush(): void {
    if (this.inTransaction) {
      this.store.db.exec('COMMIT');
      this.inTransaction = false;
    }
    this.pending = 0;
  }

  dir(record: DirRecord): void {
    this.tick();
    this.insertDir.run(
      this.snapshotId,
      this.store.internPath(record.path),
      record.depth,
      record.logical,
      record.disk,
      record.freeable,
      record.files,
      record.dirs,
      record.hardlinked,
      record.newestMtime,
      record.maxPathLength,
      record.errors,
      record.flags,
    );
  }

  largeFile(record: LargeFileRecord): void {
    this.tick();
    this.insertLargeFile.run(
      this.snapshotId,
      this.store.internPath(record.path),
      record.logical,
      record.disk,
      record.mtime,
      record.nlink,
    );
  }

  link(record: LinkRecord): void {
    this.tick();
    this.insertLink.run(this.snapshotId, this.store.internPath(record.path), record.target);
  }

  gitMarker(record: GitMarkerRecord): void {
    this.tick();
    this.insertGitMarker.run(this.snapshotId, this.store.internPath(record.path), record.kind, record.gitdir);
  }

  error(record: ScanErrorRecord): void {
    this.tick();
    this.insertError.run(this.snapshotId, record.path, record.op, record.code);
  }
}
