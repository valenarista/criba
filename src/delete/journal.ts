// Diario de borrado: %LOCALAPPDATA%\criba\diario.jsonl, una línea por ítem. Sirve para saber qué
// se borró, con qué método y cuánto liberó, y para terminar lo que quedó a medio borrar.
import fs from 'node:fs';
import path from 'node:path';
import type { CandidateScope } from '../classify/types.ts';
import { pathKey } from '../util/paths.ts';
import { lockRenamed, type LockInfo } from './locks.ts';

export type DeleteMethod = 'comando' | 'worktree' | 'carpeta' | 'archivo' | 'entradas' | 'terminar';

export type DeleteResult = 'borrado' | 'parcial' | 'fallo' | 'en uso' | 'bloqueado' | 'salteado' | 'ya no existe';

export interface RemovedLink {
  path: string;
  target: string | null;
}

export interface JournalEntry {
  at: string;
  session: string;
  analysis: number | null;
  snapshot: number | null;
  id: string | null;
  path: string;
  scope: CandidateScope | null;
  rule: string | null;
  what: string | null;
  method: DeleteMethod;
  command: string | null;
  /** Liberable según la foto. */
  expected: number | null;
  /** Liberable medido justo antes. */
  measured: number | null;
  freeBefore: number | null;
  freeAfter: number | null;
  result: DeleteResult;
  details: string[];
  confirmation: 'simple' | 'reforzada' | null;
  verdict: string | null;
  /** Carpetas renombradas que quedaron sin borrar. */
  leftovers: string[];
  linksRemoved: RemovedLink[];
}

export function journalFile(dataDir: string): string {
  return path.join(dataDir, 'diario.jsonl');
}

export function appendJournal(dataDir: string, entry: JournalEntry): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.appendFileSync(journalFile(dataDir), `${JSON.stringify(entry)}\n`, 'utf8');
}

export function readJournal(dataDir: string): JournalEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(journalFile(dataDir), 'utf8');
  } catch {
    return [];
  }
  const entries: JournalEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as JournalEntry);
    } catch {
      // línea cortada por un corte de luz: se ignora
    }
  }
  return entries;
}

export interface Leftover {
  path: string;
  original: string;
  since: string;
}

/** Carpetas `.criba-borrando` que siguen en disco, según el diario y las reservas viejas. */
export function pendingLeftovers(
  dataDir: string,
  fromLocks: ReadonlyArray<Pick<LockInfo, 'path' | 'renamed' | 'renamedEntries' | 'createdAt'>>,
): Leftover[] {
  const found = new Map<string, Leftover>();
  for (const entry of readJournal(dataDir)) {
    for (const leftover of entry.leftovers ?? []) found.set(pathKey(leftover), { path: leftover, original: entry.path, since: entry.at });
  }
  for (const lock of fromLocks) {
    const since = new Date(lock.createdAt).toISOString();
    for (const item of lockRenamed(lock)) {
      found.set(pathKey(item.renamed), { path: item.renamed, original: item.original, since });
    }
  }
  return [...found.values()].filter((item) => fs.existsSync(item.path));
}
