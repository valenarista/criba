// Índice en memoria de las carpetas guardadas en una foto.
import path from 'node:path';
import type { DirStatRow } from '../store/db.ts';
import { pathKey } from '../util/paths.ts';

export class DirIndex {
  private readonly byKey = new Map<string, DirStatRow>();
  private readonly byId = new Map<number, DirStatRow>();
  private readonly children = new Map<number, DirStatRow[]>();
  readonly rows: readonly DirStatRow[];

  constructor(rows: readonly DirStatRow[]) {
    this.rows = rows;
    for (const row of rows) {
      this.byKey.set(pathKey(row.path), row);
      this.byId.set(row.pathId, row);
    }
    for (const row of rows) {
      const list = this.children.get(row.parentId);
      if (list) list.push(row);
      else this.children.set(row.parentId, [row]);
    }
  }

  get(fullPath: string): DirStatRow | undefined {
    return this.byKey.get(pathKey(fullPath));
  }

  childrenOf(fullPath: string): DirStatRow[] {
    const row = this.get(fullPath);
    return row ? (this.children.get(row.pathId) ?? []) : [];
  }

  /** Subcarpetas guardadas hasta `maxDepth` niveles por debajo. */
  descendants(fullPath: string, maxDepth: number): DirStatRow[] {
    const result: DirStatRow[] = [];
    const start = this.get(fullPath);
    if (!start) return result;
    const queue: Array<[DirStatRow, number]> = [[start, 0]];
    while (queue.length > 0) {
      const [row, depth] = queue.shift() as [DirStatRow, number];
      if (depth >= maxDepth) continue;
      for (const child of this.children.get(row.pathId) ?? []) {
        result.push(child);
        queue.push([child, depth + 1]);
      }
    }
    return result;
  }

  /** Expande un patrón con comodines «*» en segmentos usando solo las carpetas guardadas. */
  expand(pattern: string): DirStatRow[] {
    const parts = pattern.split('\\');
    const firstGlob = parts.findIndex((part) => part.includes('*'));
    if (firstGlob === -1) {
      const row = this.get(pattern);
      return row ? [row] : [];
    }
    let current = [this.get(parts.slice(0, firstGlob).join('\\') || `${parts[0]}\\`)].filter(
      (row): row is DirStatRow => row !== undefined,
    );
    for (const part of parts.slice(firstGlob)) {
      const matcher = segmentMatcher(part);
      const next: DirStatRow[] = [];
      for (const row of current) {
        for (const child of this.children.get(row.pathId) ?? []) {
          if (matcher(path.win32.basename(child.path))) next.push(child);
        }
      }
      current = next;
    }
    return current;
  }
}

function segmentMatcher(pattern: string): (name: string) => boolean {
  if (pattern === '*') return () => true;
  if (!pattern.includes('*')) {
    const lower = pattern.toLowerCase();
    return (name) => name.toLowerCase() === lower;
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  const regex = new RegExp(`^${escaped}$`, 'i');
  return (name) => regex.test(name);
}
