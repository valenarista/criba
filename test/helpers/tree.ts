// Árboles sintéticos en carpetas temporales: archivos de tamaño conocido, junctions,
// enlaces duros, rutas largas, carpetas sin permiso y repositorios git con worktrees.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DirRecord,
  GitMarkerRecord,
  LargeFileRecord,
  LinkRecord,
  ScanErrorRecord,
  ScanSink,
} from '../../src/scan/types.ts';

export class TempTree {
  readonly root: string;
  private readonly denied: string[] = [];
  private static dirSymlinkSupport: boolean | null = null;

  private constructor(root: string) {
    this.root = root;
  }

  static create(prefix = 'criba-test-'): TempTree {
    const base = process.env.CRIBA_TEST_TMP ?? os.tmpdir();
    return new TempTree(fs.realpathSync.native(fs.mkdtempSync(path.join(base, prefix))));
  }

  /** Árbol en una carpeta elegida (la usa la demo). La carpeta no tiene que existir o tiene que estar vacía. */
  static at(root: string): TempTree {
    fs.mkdirSync(root, { recursive: true });
    if (fs.readdirSync(root).length > 0) throw new Error(`La carpeta ${root} no está vacía.`);
    return new TempTree(fs.realpathSync.native(root));
  }

  path(...parts: string[]): string {
    return path.join(this.root, ...parts);
  }

  dir(relative: string): string {
    const full = this.path(relative);
    fs.mkdirSync(full, { recursive: true });
    return full;
  }

  /** Crea un archivo con `content` o con `size` bytes. */
  file(relative: string, content: string | number, mtime?: Date): string {
    const full = this.path(relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === 'number' ? Buffer.alloc(content, 0x61) : content);
    if (mtime) fs.utimesSync(full, mtime, mtime);
    return full;
  }

  junction(linkRelative: string, target: string): string {
    const link = this.path(linkRelative);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', link, target], { stdio: 'ignore', windowsHide: true });
    return link;
  }

  /** Symlink de carpeta (mklink /D). En Windows exige Modo desarrollador o administrador. */
  dirSymlink(linkRelative: string, target: string): string {
    const link = this.path(linkRelative);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, 'dir');
    return link;
  }

  /** Comprueba una vez si este entorno permite crear symlinks de carpeta. */
  static canCreateDirSymlink(): boolean {
    if (TempTree.dirSymlinkSupport !== null) return TempTree.dirSymlinkSupport;
    const probe = TempTree.create('criba-sym-probe-');
    try {
      const target = probe.dir('destino');
      probe.dirSymlink('enlace', target);
      TempTree.dirSymlinkSupport = true;
    } catch {
      TempTree.dirSymlinkSupport = false;
    } finally {
      probe.cleanup();
    }
    return TempTree.dirSymlinkSupport;
  }

  hardlink(existingRelative: string, newRelative: string): string {
    const target = this.path(newRelative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.linkSync(this.path(existingRelative), target);
    return target;
  }

  /** Carpeta anidada cuya ruta supera `minLength` caracteres. */
  longDir(relative: string, minLength: number): string {
    let current = this.path(relative);
    let index = 0;
    while (current.length < minLength) current = path.join(current, `segmento_largo_${String(index++).padStart(3, '0')}`);
    fs.mkdirSync(current, { recursive: true });
    return current;
  }

  /** Quita el permiso de listar a la carpeta (icacls, sin admin, solo en archivos propios). */
  denyList(relative: string): string {
    const full = this.dir(relative);
    execFileSync('icacls', [full, '/deny', `${os.userInfo().username}:(RD)`], { stdio: 'ignore', windowsHide: true });
    this.denied.push(full);
    return full;
  }

  /** Fecha de los commits que haga `git()` (ISO); por defecto, ahora. */
  gitDate: string | null = null;

  git(cwdRelative: string, ...args: string[]): string {
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(this.root, '.gitconfig-test') };
    if (this.gitDate) Object.assign(env, { GIT_AUTHOR_DATE: this.gitDate, GIT_COMMITTER_DATE: this.gitDate });
    return execFileSync(
      'git',
      ['-c', 'user.name=criba', '-c', 'user.email=criba@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args],
      { cwd: this.path(cwdRelative), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env },
    ).trim();
  }

  /** Pone `date` como fecha de modificación de todo lo que hay en la carpeta (sin entrar en carpetas .git ni en enlaces). */
  age(relative: string, date: Date): void {
    const visit = (full: string): void => {
      const stats = fs.lstatSync(full);
      if (stats.isSymbolicLink()) return;
      if (stats.isDirectory() && path.basename(full) !== '.git') {
        for (const name of fs.readdirSync(full)) visit(path.join(full, name));
      }
      fs.utimesSync(full, date, date);
    };
    visit(this.path(relative));
  }

  cleanup(): void {
    for (const full of this.denied) {
      try {
        execFileSync('icacls', [full, '/remove:d', os.userInfo().username], { stdio: 'ignore', windowsHide: true });
      } catch {
        // la carpeta pudo haberse borrado en el test
      }
    }
    // fs.rm quita las junctions sin seguirlas (verificado en el diseño).
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Sink en memoria para probar el escáner sin base de datos. */
export function collectSink() {
  const result = {
    dirs: [] as DirRecord[],
    largeFiles: [] as LargeFileRecord[],
    links: [] as LinkRecord[],
    gitMarkers: [] as GitMarkerRecord[],
    errors: [] as ScanErrorRecord[],
  };
  const sink: ScanSink = {
    dir: (record) => result.dirs.push(record),
    largeFile: (record) => result.largeFiles.push(record),
    link: (record) => result.links.push(record),
    gitMarker: (record) => result.gitMarkers.push(record),
    error: (record) => result.errors.push(record),
  };
  return { sink, result };
}
