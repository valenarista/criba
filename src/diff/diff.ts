// Comparación de dos fotos. Además del delta por carpeta, «explica» el cambio: baja por el
// árbol y atribuye a cada carpeta solo lo que no explican sus subcarpetas con cambios grandes,
// para no listar C:\, C:\Users y C:\Users\ana con la misma cifra.
import type { DirStatRow, SnapshotRow, Store } from '../store/db.ts';
import { volumeAccounting, type VolumeAccounting } from '../scan/snapshot.ts';

export type ChangeStatus = 'creció' | 'achicó' | 'nueva' | 'desapareció' | 'igual';

export interface DirChange {
  pathId: number;
  path: string;
  before: number | null;
  after: number | null;
  delta: number;
  /** Parte del delta que no explican las subcarpetas con cambios significativos. */
  own: number;
  status: ChangeStatus;
  filesBefore: number | null;
  filesAfter: number | null;
}

export interface LargeFileChange {
  path: string;
  before: number | null;
  after: number | null;
  delta: number;
  status: ChangeStatus;
}

export interface DiffResult {
  from: SnapshotRow;
  to: SnapshotRow;
  minDelta: number;
  totalDelta: number;
  /** Carpetas que explican el cambio, de mayor crecimiento a mayor reducción. */
  explained: DirChange[];
  largeFiles: LargeFileChange[];
  volumeFrom: VolumeAccounting | null;
  volumeTo: VolumeAccounting | null;
}

interface TreeNode {
  pathId: number;
  path: string;
  before: DirStatRow | undefined;
  after: DirStatRow | undefined;
  delta: number;
  children: TreeNode[];
}

function statusOf(before: number | null, after: number | null): ChangeStatus {
  if (before === null) return 'nueva';
  if (after === null) return 'desapareció';
  if (after > before) return 'creció';
  if (after < before) return 'achicó';
  return 'igual';
}

export function compareSnapshots(store: Store, from: SnapshotRow, to: SnapshotRow, minDelta: number): DiffResult {
  const beforeRows = new Map(store.dirStats(from.id).map((row) => [row.pathId, row]));
  const afterRows = new Map(store.dirStats(to.id).map((row) => [row.pathId, row]));
  const nodes = new Map<number, TreeNode>();
  for (const id of new Set([...beforeRows.keys(), ...afterRows.keys()])) {
    const before = beforeRows.get(id);
    const after = afterRows.get(id);
    const row = (after ?? before) as DirStatRow;
    nodes.set(id, { pathId: id, path: row.path, before, after, delta: (after?.disk ?? 0) - (before?.disk ?? 0), children: [] });
  }

  // Cada nodo cuelga del ancestro guardado más cercano.
  const rootId = to.rootPathId;
  for (const node of nodes.values()) {
    if (node.pathId === rootId) continue;
    let parentId = (node.after ?? node.before)?.parentId ?? 0;
    while (parentId !== 0 && !nodes.has(parentId)) parentId = store.parentOf(parentId);
    nodes.get(parentId)?.children.push(node);
  }

  const explained: DirChange[] = [];
  const visit = (node: TreeNode): void => {
    const significant = node.children.filter((child) => Math.abs(child.delta) >= minDelta);
    for (const child of significant) visit(child);
    const covered = significant.reduce((sum, child) => sum + child.delta, 0);
    const own = node.delta - covered;
    if (Math.abs(own) >= minDelta) {
      const before = node.before?.disk ?? null;
      const after = node.after?.disk ?? null;
      explained.push({
        pathId: node.pathId,
        path: node.path,
        before,
        after,
        delta: node.delta,
        own,
        status: statusOf(before, after),
        filesBefore: node.before?.files ?? null,
        filesAfter: node.after?.files ?? null,
      });
    }
  };
  const root = nodes.get(rootId);
  if (root) visit(root);
  explained.sort((a, b) => b.own - a.own);

  const filesBefore = new Map(store.largeFiles(from.id, 100_000).map((file) => [file.path.toLowerCase(), file]));
  const filesAfter = new Map(store.largeFiles(to.id, 100_000).map((file) => [file.path.toLowerCase(), file]));
  const largeFiles: LargeFileChange[] = [];
  for (const key of new Set([...filesBefore.keys(), ...filesAfter.keys()])) {
    const before = filesBefore.get(key)?.disk ?? null;
    const after = filesAfter.get(key)?.disk ?? null;
    const delta = (after ?? 0) - (before ?? 0);
    if (Math.abs(delta) < minDelta) continue;
    const file = filesAfter.get(key) ?? filesBefore.get(key);
    largeFiles.push({ path: file?.path ?? key, before, after, delta, status: statusOf(before, after) });
  }
  largeFiles.sort((a, b) => b.delta - a.delta);

  return {
    from,
    to,
    minDelta,
    totalDelta: to.disk - from.disk,
    explained,
    largeFiles,
    volumeFrom: volumeAccounting(from),
    volumeTo: volumeAccounting(to),
  };
}
