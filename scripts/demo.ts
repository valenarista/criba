// Demo de Criba: arma un disco sintético con las lecciones del diseño, lo escanea, lo analiza
// aislado del entorno real (sin variables, configuración ni sesiones de agentes de esta PC),
// genera el informe y opcionalmente corre una sesión de borrado (--delete) sobre ese disco
// sintético. Escribe solo en la carpeta de la demo (que borra al terminar) y en --out.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeSnapshot } from '../src/classify/analyze.ts';
import { consoleIo, type Io } from '../src/cli/io.ts';
import { consolePrompt } from '../src/commands/delete.ts';
import type { CommandRunner } from '../src/delete/execute.ts';
import type { ProcessInfo } from '../src/delete/processes.ts';
import { runDeleteSession, type DeleteSessionResult, type Prompt } from '../src/delete/session.ts';
import { renderHtml } from '../src/report/html.ts';
import { renderMarkdown } from '../src/report/markdown.ts';
import { buildReportModel } from '../src/report/model.ts';
import { isEmbeddedLocation } from '../src/repos/git.ts';
import { encodeClaudeProject } from '../src/repos/sessions.ts';
import { DEFAULT_MIN_DIR_BYTES, DEFAULT_MIN_FILE_BYTES, takeSnapshot } from '../src/scan/snapshot.ts';
import { Store } from '../src/store/db.ts';
import { countOf, formatBytes } from '../src/util/format.ts';
import { isSameOrInside, pathKey } from '../src/util/paths.ts';
import { TempTree } from '../test/helpers/tree.ts';

const HELP = `npm run demo -- [opciones]

  --root <carpeta>  dónde armar el disco sintético (no tiene que existir o tiene que estar
                    vacía); por defecto, una carpeta temporal nueva (con --delete, fuera de
                    AppData, por ejemplo C:\\demo)
  --out <carpeta>   dónde guardar el informe y los datos de la demo (por defecto %TEMP%\\criba-demo)
  --delete          correr la sesión interactiva de borrado sobre el disco sintético
  --plan            con --delete: comprobar todo sin reservar ni borrar (no requiere TTY)
  --risk <nivel>    con --delete: solo «bajo» o solo «medio»
  --group <texto>   con --delete: solo los repos cuyo nombre o ruta contengan el texto
  --keep            no borrar el disco sintético al terminar
  --open            abrir el HTML en el navegador`;

const DEMO_NOT_INTERACTIVE = [
  'npm run demo -- --delete pide confirmación ítem por ítem y solo corre en una terminal interactiva.',
  'Para ver las comprobaciones sin terminal interactiva usá: npm run demo -- --delete --plan',
].join('\n');

const MiB = 1024 ** 2;
const DAY = 86_400_000;

export interface DemoOptions {
  root?: string;
  out?: string;
  keep?: boolean;
  open?: boolean;
  delete?: boolean;
  plan?: boolean;
  risk?: 'bajo' | 'medio';
  group?: string;
  /** Solo para tests o capturas controladas. */
  io?: Io;
  prompt?: Prompt;
  now?: number;
  driveRoot?: string;
  listProcesses?: () => Promise<ProcessInfo[]>;
  freeSpace?: (anyPath: string) => Promise<number | null>;
}

export interface DemoResult {
  code: number;
  root?: string;
  outDir?: string;
  dbFile?: string;
  deleteDataDir?: string;
  deleteResult?: DeleteSessionResult;
}

/** Variables de entorno sintéticas para aislar el análisis y el borrado de la PC real. */
export function demoEnvFor(home: string): NodeJS.ProcessEnv {
  return {
    USERPROFILE: home,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    TEMP: path.join(home, 'AppData', 'Local', 'Temp'),
    TMP: path.join(home, 'AppData', 'Local', 'Temp'),
    OneDrive: '',
    OneDriveConsumer: '',
    OneDriveCommercial: '',
  };
}

/**
 * Crea la carpeta para `npm run demo -- --delete` fuera de AppData (por ejemplo `C:\demo`),
 * contemplando que una demo armada bajo AppData cuenta como embebida para `criba delete` directo.
 * Nunca toca un `C:\demo` que ya exista; si no tiene permiso en la raíz del disco, cae a `%TEMP%`.
 */
export function createDeleteTree(driveRoot?: string): { tree: TempTree; fellBackToTemp: boolean } {
  const drive = driveRoot ?? path.parse(process.env.SystemDrive ? `${process.env.SystemDrive}\\` : os.tmpdir()).root;
  const preferred = path.join(drive, 'demo');
  try {
    fs.mkdirSync(preferred);
    return { tree: TempTree.at(preferred), fellBackToTemp: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      try {
        return { tree: TempTree.at(fs.mkdtempSync(path.join(drive, 'criba-demo-'))), fellBackToTemp: false };
      } catch (fallbackError) {
        const fallbackCode = (fallbackError as NodeJS.ErrnoException)?.code;
        if (fallbackCode === 'EACCES' || fallbackCode === 'EPERM' || fallbackCode === 'EROFS') {
          return { tree: TempTree.create('criba-demo-'), fellBackToTemp: true };
        }
        throw fallbackError;
      }
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      return { tree: TempTree.create('criba-demo-'), fellBackToTemp: true };
    }
    throw error;
  }
}

/**
 * Ejecutor seguro de comandos oficiales para la demo: nunca corre herramientas globales (como
 * `npm cache clean --force`) contra el sistema real; solo vacía la caché sintética dentro de la demo.
 */
export function demoCommandRunner(treeRoot: string, home: string): CommandRunner {
  const allowed: Record<string, string> = {
    'npm cache clean --force': path.join(home, 'AppData', 'Local', 'npm-cache'),
  };
  return async (command) => {
    const target = allowed[command];
    if (!target || !isSameOrInside(target, treeRoot)) {
      return { code: 1, output: 'Demo aislada: no se ejecutan comandos externos sobre el sistema real.' };
    }
    if (fs.existsSync(target)) {
      for (const entry of fs.readdirSync(target)) {
        fs.rmSync(path.join(target, entry), { recursive: true, force: true, maxRetries: 3 });
      }
    }
    return { code: 0, output: '' };
  };
}

/** Repos, worktrees, cachés y una carpeta externa con un JDK. Devuelve la carpeta de usuario simulada. */
export function buildScenario(tree: TempTree, now: number): string {
  const old = new Date(now - 60 * DAY);
  const recent = new Date(now - 2 * 3_600_000);
  tree.gitDate = old.toISOString();
  const repo = (relative: string, files: Record<string, string>): void => {
    for (const [name, content] of Object.entries(files)) tree.file(`${relative}\\${name}`, content);
    tree.git(relative, 'init', '-q');
    tree.git(relative, 'add', '-A');
    tree.git(relative, 'commit', '-q', '-m', 'inicial');
  };
  const home = 'Users\\ana';
  const repos = `${home}\\repos`;

  // tienda-web (Claude Code): su node_modules es destino de la junction de un worktree con
  // trabajo sin integrar, así que se conserva; dist se puede borrar.
  repo(`${repos}\\tienda-web`, {
    'package.json': '{ "name": "tienda-web", "scripts": { "build": "vite build" } }\n',
    'package-lock.json': '{}\n',
    '.gitignore': 'node_modules/\ndist/\n',
    'CLAUDE.md': '# tienda-web\n\nTienda online en Vite. Tests con `npm test`.\n',
    'src\\main.js': 'console.log("tienda")\n',
  });
  tree.file(`${repos}\\tienda-web\\node_modules\\vite\\dist\\node.js`, 52 * MiB);
  tree.file(`${repos}\\tienda-web\\dist\\assets\\index.js`, 8 * MiB);
  tree.git(`${repos}\\tienda-web`, 'worktree', 'add', '-q', '-b', 'feature/pagos', tree.path(repos, 'tienda-web-pagos'));
  tree.file(`${repos}\\tienda-web-pagos\\src\\pagos.js`, 'export const pagar = () => {}\n');
  tree.git(`${repos}\\tienda-web-pagos`, 'add', '-A');
  tree.git(`${repos}\\tienda-web-pagos`, 'commit', '-q', '-m', 'Pagos con tarjeta');
  tree.file(`${repos}\\tienda-web-pagos\\src\\borrador.js`, '// sin commitear\n');
  tree.junction(`${repos}\\tienda-web-pagos\\node_modules`, tree.path(repos, 'tienda-web', 'node_modules'));

  // app-movil (Codex): APK entregadas como evidencia y un script que usa un JDK de una
  // carpeta con nombre de copia vieja de build.
  repo(`${repos}\\app-movil`, {
    'settings.gradle': 'include ":app"\n',
    'gradlew': '#!/bin/sh\n',
    'app\\build.gradle': 'plugins { id "com.android.application" }\n',
    '.gitignore': 'build/\n.gradle/\n',
    '.criba.yml': 'version: 1\n# Las APK que se entregaron: evidencia, nunca se borran.\nevidence: [artifacts/**]\n',
    'AGENTS.md': '# app-movil\n\nApp Android. Compilar con `scripts/build.ps1`.\n',
    'scripts\\build.ps1': `$env:JAVA_HOME = "${tree.path('build-viejo', 'jdk-21')}"\n./gradlew assembleRelease\n`,
  });
  tree.file(`${repos}\\app-movil\\artifacts\\releases\\app-1.4.0-release.apk`, 55 * MiB);
  tree.file(`${repos}\\app-movil\\app\\build\\outputs\\apk\\debug\\app-debug.apk`, 12 * MiB);
  tree.file('build-viejo\\jdk-21\\release', 'JAVA_VERSION="21"\n');
  tree.file('build-viejo\\jdk-21\\lib\\modules', 52 * MiB);
  tree.file('build-viejo\\jdk-21\\bin\\java.exe', MiB);
  tree.file('build-viejo\\gradle-home\\caches\\modules-2\\files.bin', 4 * MiB);
  tree.dir('build-viejo\\gradle-home\\wrapper\\dists');

  // landing: vieja y con lockfile (bajo riesgo); portfolio-viejo: sin lockfile (riesgo medio).
  repo(`${repos}\\landing`, { 'package.json': '{ "name": "landing" }\n', 'package-lock.json': '{}\n', '.gitignore': 'node_modules/\n' });
  tree.file(`${repos}\\landing\\node_modules\\astro\\index.js`, 24 * MiB);
  repo(`${repos}\\portfolio-viejo`, { 'package.json': '{ "name": "portfolio" }\n', '.gitignore': 'node_modules/\n' });
  tree.file(`${repos}\\portfolio-viejo\\node_modules\\react\\index.js`, 18 * MiB);

  // api-pedidos: una sesión de Claude Code de hace dos horas la protege.
  repo(`${repos}\\api-pedidos`, { 'package.json': '{ "name": "api-pedidos" }\n', 'package-lock.json': '{}\n', '.gitignore': 'node_modules/\n' });
  tree.file(`${repos}\\api-pedidos\\node_modules\\express\\index.js`, 10 * MiB);

  // Cachés, temporales y descargas del usuario.
  tree.file(`${home}\\AppData\\Local\\npm-cache\\_cacache\\content-v2\\sha512.bin`, 16 * MiB);
  tree.file(`${home}\\AppData\\Local\\Temp\\vite-build-1234\\chunk.tmp`, 10 * MiB);
  tree.file(`${home}\\AppData\\Local\\Temp\\en-uso.tmp`, 'recién creado');
  tree.file(`${home}\\.gradle\\caches\\modules-2\\files.bin`, 20 * MiB);
  tree.file(`${home}\\Downloads\\node-v20-x64.msi`, 14 * MiB);

  for (const relative of [home, 'build-viejo']) tree.age(relative, old);
  fs.utimesSync(tree.path(home, 'AppData', 'Local', 'Temp', 'en-uso.tmp'), recent, recent);
  const session = tree.file(`${home}\\.claude\\projects\\${encodeClaudeProject(tree.path(repos, 'api-pedidos'))}\\sesion.jsonl`, '{}\n');
  fs.utimesSync(session, recent, recent);
  return tree.path(home);
}

export async function runDemo(options: DemoOptions): Promise<DemoResult> {
  const io = options.io ?? consoleIo();
  const isDelete = options.delete ?? false;
  const plan = options.plan ?? false;

  if ((plan || options.risk !== undefined || options.group !== undefined) && !isDelete) {
    io.err('Las opciones --plan, --risk y --group se usan junto con --delete.');
    return { code: 2 };
  }
  if (isDelete && !plan && !options.prompt && process.stdin.isTTY !== true) {
    io.err(DEMO_NOT_INTERACTIVE);
    return { code: 2 };
  }

  const now = options.now ?? Date.now();
  let tree: TempTree;
  let fellBackToTemp = false;
  if (options.root) {
    tree = TempTree.at(path.resolve(options.root));
  } else if (isDelete) {
    ({ tree, fellBackToTemp } = createDeleteTree(options.driveRoot));
  } else {
    tree = TempTree.create('criba-demo-');
  }

  const outDir = path.resolve(options.out ?? path.join(os.tmpdir(), 'criba-demo'));
  if (isSameOrInside(outDir, tree.root) || isSameOrInside(tree.root, outDir)) {
    if (!options.keep) tree.cleanup();
    io.err(`--out (${outDir}) no puede superponerse con --root (${tree.root}).`);
    return { code: 2 };
  }

  fs.mkdirSync(outDir, { recursive: true });
  const dbFile = path.join(outDir, 'criba-demo.db');
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbFile}${suffix}`, { force: true });

  let store: Store | undefined;
  try {
    if (fellBackToTemp) {
      io.err('No se pudo crear la carpeta de la demo fuera de AppData; se usa %TEMP% (la sesión de --delete igual corre aislada).');
    }
    io.err(`Armando el disco sintético en ${tree.root}…`);
    const home = buildScenario(tree, now);
    const demoEnv = demoEnvFor(home);
    store = Store.open(dbFile);
    io.err('Escaneando…');
    const { snapshot } = await takeSnapshot(store, {
      root: tree.root,
      minDirBytes: DEFAULT_MIN_DIR_BYTES,
      minFileBytes: DEFAULT_MIN_FILE_BYTES,
      knownChildren: [],
    });
    io.err('Analizando…');
    const analysis = await analyzeSnapshot(store, snapshot, {
      now,
      home,
      env: demoEnv,
      environmentRefs: [],
      userConfigRefs: [],
    });
    analysis.id = store.saveAnalysis(analysis);
    const model = buildReportModel(store, snapshot, analysis, now);
    const base = path.join(outDir, 'informe-demo');
    fs.writeFileSync(`${base}.html`, renderHtml(model), 'utf8');
    fs.writeFileSync(`${base}.md`, renderMarkdown(model), 'utf8');
    io.out(`Bajo riesgo para borrar: ${formatBytes(model.totals.lowRisk)} en ${countOf(model.totals.lowRiskCount, 'ítem', 'ítems')}`);
    io.out(`Riesgo medio, para revisar: ${formatBytes(model.totals.medium)} en ${countOf(model.totals.mediumCount, 'ítem', 'ítems')}`);
    if (isDelete) {
      const kept = analysis.candidates.filter((candidate) => candidate.action === 'conservar');
      const keptBytes = kept.reduce((sum, candidate) => sum + candidate.disk, 0);
      io.out(`Protegidos (se conservan y nunca se ofrecen): ${countOf(kept.length, 'ítem', 'ítems')} (${formatBytes(keptBytes)})`);
    }
    io.out(`HTML:     ${base}.html`);
    io.out(`Markdown: ${base}.md`);

    let deleteDataDir: string | undefined;
    let deleteResult: DeleteSessionResult | undefined;
    if (isDelete) {
      deleteDataDir = path.join(outDir, 'criba-delete-demo');
      fs.rmSync(deleteDataDir, { recursive: true, force: true });
      fs.mkdirSync(deleteDataDir, { recursive: true });
      io.out(`Demo aislada en ${tree.root}: nada fuera de esa carpeta se toca (los comandos oficiales solo limpian el disco sintético).`);
      deleteResult = await runDeleteSession({
        store,
        snapshot,
        analysis,
        io,
        dataDir: deleteDataDir,
        plan,
        prompt: plan ? undefined : (options.prompt ?? consolePrompt),
        env: demoEnv,
        home,
        runCommand: demoCommandRunner(tree.root, home),
        ...(options.now !== undefined ? { now: () => options.now as number } : {}),
        ...(options.risk !== undefined ? { risk: options.risk } : {}),
        ...(options.group !== undefined ? { group: options.group } : {}),
        ...(options.listProcesses ? { listProcesses: options.listProcesses } : {}),
        ...(options.freeSpace ? { freeSpace: options.freeSpace } : {}),
      });
      if (plan && !options.keep) {
        io.out('Para probar el borrado interactivo sobre la demo, corré en una terminal: npm run demo -- --delete');
      }
    }

    if (options.keep) {
      io.out(`Disco sintético: ${tree.root} (base de datos: ${dbFile})`);
      if (isEmbeddedLocation(tree.root)) {
        io.out('Nota: esta carpeta está bajo AppData o una ruta de herramientas; si corrés «criba delete» directo sobre la base, los repos cuentan como embebidos (usá --root C:\\demo).');
      }
    }
    if (options.open) {
      spawn('cmd.exe', ['/d', '/c', 'start', '""', `${base}.html`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    return {
      code: 0,
      root: tree.root,
      outDir,
      dbFile,
      ...(deleteDataDir !== undefined ? { deleteDataDir } : {}),
      ...(deleteResult !== undefined ? { deleteResult } : {}),
    };
  } finally {
    store?.close();
    if (!options.keep) {
      tree.cleanup();
      if (isDelete) io.err(`Carpeta de la demo eliminada: ${tree.root}`);
    }
  }
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  let values: ReturnType<typeof parseArgs>['values'];
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        root: { type: 'string' },
        out: { type: 'string' },
        keep: { type: 'boolean' },
        open: { type: 'boolean' },
        delete: { type: 'boolean' },
        plan: { type: 'boolean' },
        risk: { type: 'string' },
        group: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (error) {
    console.error(`Opción inválida: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const risk = values.risk as string | undefined;
  if (risk !== undefined && risk !== 'bajo' && risk !== 'medio') {
    console.error('--risk acepta «bajo» o «medio»: lo de riesgo alto se conserva y nunca se borra.');
    return 2;
  }
  const result = await runDemo({
    ...(typeof values.root === 'string' ? { root: values.root } : {}),
    ...(typeof values.out === 'string' ? { out: values.out } : {}),
    ...(values.keep ? { keep: true } : {}),
    ...(values.open ? { open: true } : {}),
    ...(values.delete ? { delete: true } : {}),
    ...(values.plan ? { plan: true } : {}),
    ...(risk !== undefined ? { risk } : {}),
    ...(typeof values.group === 'string' ? { group: values.group } : {}),
  });
  return result.code;
}

const isMain = process.argv[1] !== undefined && pathKey(path.resolve(process.argv[1])) === pathKey(fileURLToPath(import.meta.url));
if (isMain) process.exitCode = await main();
