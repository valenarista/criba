// Utilidades comunes a los comandos.
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { Store, type SnapshotRow } from '../store/db.ts';

export class UsageError extends Error {}

export function parse<T extends NonNullable<ParseArgsConfig['options']>>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(`Opción inválida: ${message}`);
  }
}

export function openStore(dbOption: string | undefined): Store {
  return dbOption ? Store.open(dbOption) : Store.open();
}

export function parseId(value: string | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  const id = Number(value.replace(/^#/, ''));
  if (!Number.isInteger(id) || id <= 0) throw new UsageError(`${label} inválida: «${value}».`);
  return id;
}

export function requireSnapshot(store: Store, id: number | undefined): SnapshotRow {
  if (id !== undefined) {
    const snapshot = store.getSnapshot(id);
    if (!snapshot) throw new UsageError(`No existe la foto #${id}. Listado: criba snapshots`);
    return snapshot;
  }
  const latest = store.latestComplete();
  if (!latest) throw new UsageError('Todavía no hay fotos completas. Empezá con: criba scan C:\\');
  return latest;
}
