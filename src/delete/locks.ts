// Reservas compartidas entre sesiones de Criba: un archivo por ruta en %LOCALAPPDATA%\criba\locks,
// creado en exclusiva. Una reserva bloquea la misma ruta, las de adentro y las que la contienen.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSameOrInside, normalizePath, pathKey } from '../util/paths.ts';

export interface RenamedEntry {
  /** Ruta original de la carpeta renombrada (en Temp, la entrada específica). */
  original: string;
  /** Ruta temporal `.criba-borrando`. */
  renamed: string;
}

export interface LockInfo {
  pid: number;
  session: string;
  path: string;
  createdAt: number;
  /** Nombre temporal mientras se borra (`.criba-borrando`) para un ítem único. */
  renamed?: string;
  /** Nombres temporales mientras se borran entradas de carpeta (p. ej. en Temp). */
  renamedEntries?: RenamedEntry[];
  file: string;
}

/** Carpetas `.criba-borrando` registradas en una reserva (formato simple o por entradas). */
export function lockRenamed(lock: Pick<LockInfo, 'path' | 'renamed' | 'renamedEntries'>): RenamedEntry[] {
  const seen = new Set<string>();
  const list: RenamedEntry[] = [];
  const push = (original: string, renamed: string): void => {
    const key = pathKey(renamed);
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ original, renamed });
  };
  for (const entry of lock.renamedEntries ?? []) {
    if (typeof entry.original === 'string' && typeof entry.renamed === 'string') push(entry.original, entry.renamed);
  }
  if (typeof lock.renamed === 'string') push(lock.path, lock.renamed);
  return list;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: existe pero es de otro usuario.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function lockName(target: string): string {
  return `${createHash('sha1').update(pathKey(target)).digest('hex').slice(0, 16)}.lock`;
}

function overlaps(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

export class Locks {
  readonly dir: string;
  readonly session: string;
  readonly pid: number;

  constructor(dataDir: string, session: string, pid = process.pid) {
    this.dir = path.join(dataDir, 'locks');
    this.session = session;
    this.pid = pid;
  }

  /** Todas las reservas legibles, vivas o no. */
  list(): LockInfo[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.lock'));
    } catch {
      return [];
    }
    const result: LockInfo[] = [];
    for (const name of names) {
      const file = path.join(this.dir, name);
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Omit<LockInfo, 'file'>;
        if (typeof data.pid === 'number' && typeof data.path === 'string') result.push({ ...data, file });
      } catch {
        // a medio escribir o ilegible: se ignora
      }
    }
    return result;
  }

  private mine(lock: LockInfo): boolean {
    return lock.pid === this.pid && lock.session === this.session;
  }

  /** Reserva viva de otra sesión que se superpone con `target`. */
  holder(target: string): LockInfo | null {
    return this.list().find((lock) => !this.mine(lock) && overlaps(lock.path, target) && isAlive(lock.pid)) ?? null;
  }

  /** Reservas de procesos que ya no existen. */
  stale(): LockInfo[] {
    return this.list().filter((lock) => !this.mine(lock) && !isAlive(lock.pid));
  }

  remove(lock: LockInfo): void {
    fs.rmSync(lock.file, { force: true });
  }

  /** Toma la reserva o devuelve quién la tiene. */
  acquire(target: string, now = Date.now()): { lock: LockInfo } | { holder: LockInfo } {
    const normalized = normalizePath(target);
    const existing = this.holder(normalized);
    if (existing) return { holder: existing };
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, lockName(normalized));
    const lock: LockInfo = { pid: this.pid, session: this.session, path: normalized, createdAt: now, file };
    const write = (): void => {
      const { file: _file, ...data } = lock;
      fs.writeFileSync(file, JSON.stringify(data), { flag: 'wx' });
    };
    try {
      write();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const current = this.list().find((item) => item.file === file);
      if (current && isAlive(current.pid) && !this.mine(current)) return { holder: current };
      fs.rmSync(file, { force: true });
      write();
    }
    // Dos sesiones pudieron reservar a la vez rutas anidadas: cede la más nueva.
    const rival = this.list().find(
      (item) =>
        !this.mine(item) &&
        overlaps(item.path, normalized) &&
        isAlive(item.pid) &&
        (item.createdAt < lock.createdAt || (item.createdAt === lock.createdAt && item.file < lock.file)),
    );
    if (rival) {
      this.remove(lock);
      return { holder: rival };
    }
    return { lock };
  }

  /** Anota un nombre temporal, para terminar el borrado si la sesión se corta. */
  markRenamed(lock: LockInfo, renamed: string, original = lock.path): void {
    const normalizedRenamed = normalizePath(renamed);
    const normalizedOriginal = normalizePath(original);
    if (pathKey(normalizedOriginal) === pathKey(lock.path) && !lock.renamedEntries) {
      lock.renamed = normalizedRenamed;
    } else {
      const entries = lockRenamed(lock);
      const key = pathKey(normalizedRenamed);
      if (!entries.some((entry) => pathKey(entry.renamed) === key)) {
        entries.push({ original: normalizedOriginal, renamed: normalizedRenamed });
      }
      delete lock.renamed;
      lock.renamedEntries = entries;
    }
    this.save(lock);
  }

  /** Quita un nombre temporal de la reserva cuando esa carpeta ya se borró por completo. */
  unmarkRenamed(lock: LockInfo, renamed: string): void {
    const key = pathKey(renamed);
    let changed = false;
    if (lock.renamed && pathKey(lock.renamed) === key) {
      delete lock.renamed;
      changed = true;
    }
    if (lock.renamedEntries) {
      const next = lock.renamedEntries.filter((entry) => pathKey(entry.renamed) !== key);
      if (next.length !== lock.renamedEntries.length) {
        if (next.length > 0) lock.renamedEntries = next;
        else delete lock.renamedEntries;
        changed = true;
      }
    }
    if (changed) this.save(lock);
  }

  private save(lock: LockInfo): void {
    const { file: _file, ...data } = lock;
    fs.writeFileSync(lock.file, JSON.stringify(data));
  }

  release(lock: LockInfo): void {
    this.remove(lock);
  }
}
