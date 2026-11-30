// Tipos compartidos entre el escáner y el almacenamiento.

/** Marcadores que se detectan por nombre dentro de cada carpeta (máscara de bits). */
export const DirFlag = {
  GIT_DIR: 1 << 0, // contiene una carpeta .git (repositorio principal)
  GIT_FILE: 1 << 1, // contiene un archivo .git (worktree o submódulo)
  PACKAGE_JSON: 1 << 2,
  PYVENV_CFG: 1 << 3, // entorno virtual de Python
  GRADLEW: 1 << 4,
  CRIBA_YML: 1 << 5,
  CLAUDE_MD: 1 << 6,
  AGENTS_MD: 1 << 7,
  NODE_MODULES: 1 << 8, // la carpeta misma se llama node_modules
  REPARSE: 1 << 9, // carpeta con punto de reanálisis que no es enlace (p. ej. OneDrive)
  INCOMPLETE: 1 << 10, // no se pudo listar completa
  LOCKFILE: 1 << 11, // package-lock.json, pnpm-lock.yaml, yarn.lock, uv.lock, poetry.lock
} as const;

/** Marcadores que obligan a guardar la carpeta aunque sea chica. */
export const ALWAYS_STORE_FLAGS = DirFlag.GIT_DIR | DirFlag.GIT_FILE | DirFlag.CRIBA_YML | DirFlag.PYVENV_CFG;

export const FILE_MARKERS: Readonly<Record<string, number>> = {
  'package.json': DirFlag.PACKAGE_JSON,
  'pyvenv.cfg': DirFlag.PYVENV_CFG,
  gradlew: DirFlag.GRADLEW,
  'gradlew.bat': DirFlag.GRADLEW,
  '.criba.yml': DirFlag.CRIBA_YML,
  'claude.md': DirFlag.CLAUDE_MD,
  'agents.md': DirFlag.AGENTS_MD,
  'package-lock.json': DirFlag.LOCKFILE,
  'pnpm-lock.yaml': DirFlag.LOCKFILE,
  'yarn.lock': DirFlag.LOCKFILE,
  'uv.lock': DirFlag.LOCKFILE,
  'poetry.lock': DirFlag.LOCKFILE,
};

export interface DirRecord {
  path: string;
  depth: number;
  /** Suma de tamaños de archivo. */
  logical: number;
  /** Espacio asignado en disco; los enlaces duros se cuentan una sola vez en todo el escaneo. */
  disk: number;
  /** Estimado de lo que se liberaría al borrar la carpeta (excluye enlaces duros). */
  freeable: number;
  files: number;
  dirs: number;
  /** Bytes en disco de archivos con más de un enlace duro. */
  hardlinked: number;
  /** mtime del archivo más reciente, en ms; null si no hay archivos. */
  newestMtime: number | null;
  /** Longitud de la ruta más larga del subárbol. */
  maxPathLength: number;
  errors: number;
  flags: number;
}

export interface LargeFileRecord {
  path: string;
  logical: number;
  disk: number;
  mtime: number;
  nlink: number;
}

export interface LinkRecord {
  path: string;
  /** Destino tal como lo informa el sistema; null si no se pudo leer. */
  target: string | null;
}

export interface GitMarkerRecord {
  /** Carpeta que contiene el .git. */
  path: string;
  kind: 'dir' | 'file';
  /** Para kind = file: el gitdir resuelto; para kind = dir: la ruta de .git. */
  gitdir: string | null;
}

export interface ScanErrorRecord {
  path: string;
  op: 'opendir' | 'readdir' | 'lstat' | 'readlink' | 'read';
  code: string;
}

export interface ScanSink {
  dir(record: DirRecord): void;
  largeFile(record: LargeFileRecord): void;
  link(record: LinkRecord): void;
  gitMarker(record: GitMarkerRecord): void;
  error(record: ScanErrorRecord): void;
}

export interface ScanTotals {
  logical: number;
  disk: number;
  freeable: number;
  files: number;
  dirs: number;
  links: number;
  errors: number;
  hardlinked: number;
  aborted: boolean;
}

export interface ScanProgress {
  files: number;
  dirs: number;
  disk: number;
  errors: number;
  current: string;
  elapsedMs: number;
}
