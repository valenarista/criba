// Demo de Criba: arma un disco sintético con las lecciones del diseño, lo escanea, lo analiza
// aislado del entorno real (sin variables, configuración ni sesiones de agentes de esta PC) y
// genera el informe. Escribe solo en la carpeta de la demo, que borra al terminar, y en --out.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeSnapshot } from '../src/classify/analyze.ts';
import { renderHtml } from '../src/report/html.ts';
import { renderMarkdown } from '../src/report/markdown.ts';
import { buildReportModel } from '../src/report/model.ts';
import { encodeClaudeProject } from '../src/repos/sessions.ts';
import { DEFAULT_MIN_DIR_BYTES, DEFAULT_MIN_FILE_BYTES, takeSnapshot } from '../src/scan/snapshot.ts';
import { Store } from '../src/store/db.ts';
import { formatBytes } from '../src/util/format.ts';
import { TempTree } from '../test/helpers/tree.ts';

const HELP = `npm run demo -- [opciones]

  --root <carpeta>  dónde armar el disco sintético (no tiene que existir o tiene que estar
                    vacía); por defecto, una carpeta temporal nueva
  --out <carpeta>   dónde guardar el informe (por defecto %TEMP%\\criba-demo)
  --keep            no borrar el disco sintético al terminar
  --open            abrir el HTML en el navegador`;

const MiB = 1024 ** 2;
const DAY = 86_400_000;

/** Repos, worktrees, cachés y una carpeta externa con un JDK. Devuelve la carpeta de usuario simulada. */
function buildScenario(tree: TempTree, now: number): string {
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

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      out: { type: 'string' },
      keep: { type: 'boolean' },
      open: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const now = Date.now();
  const tree = values.root ? TempTree.at(path.resolve(values.root)) : TempTree.create('criba-demo-');
  const outDir = path.resolve(values.out ?? path.join(os.tmpdir(), 'criba-demo'));
  fs.mkdirSync(outDir, { recursive: true });
  const dbFile = path.join(outDir, 'criba-demo.db');
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbFile}${suffix}`, { force: true });

  let store: Store | undefined;
  try {
    console.error(`Armando el disco sintético en ${tree.root}…`);
    const home = buildScenario(tree, now);
    store = Store.open(dbFile);
    console.error('Escaneando…');
    const { snapshot } = await takeSnapshot(store, {
      root: tree.root,
      minDirBytes: DEFAULT_MIN_DIR_BYTES,
      minFileBytes: DEFAULT_MIN_FILE_BYTES,
      knownChildren: [],
    });
    console.error('Analizando…');
    const analysis = await analyzeSnapshot(store, snapshot, {
      now,
      home,
      env: {
        USERPROFILE: home,
        LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        TEMP: path.join(home, 'AppData', 'Local', 'Temp'),
        TMP: path.join(home, 'AppData', 'Local', 'Temp'),
        OneDrive: '',
        OneDriveConsumer: '',
        OneDriveCommercial: '',
      },
      environmentRefs: [],
      userConfigRefs: [],
    });
    analysis.id = store.saveAnalysis(analysis);
    const model = buildReportModel(store, snapshot, analysis, now);
    const base = path.join(outDir, 'informe-demo');
    fs.writeFileSync(`${base}.html`, renderHtml(model), 'utf8');
    fs.writeFileSync(`${base}.md`, renderMarkdown(model), 'utf8');
    console.log(`Bajo riesgo para borrar: ${formatBytes(model.totals.lowRisk)} en ${model.totals.lowRiskCount} ítems`);
    console.log(`Riesgo medio, para revisar: ${formatBytes(model.totals.medium)} en ${model.totals.mediumCount} ítems`);
    console.log(`HTML:     ${base}.html`);
    console.log(`Markdown: ${base}.md`);
    if (values.keep) console.log(`Disco sintético: ${tree.root} (base de datos: ${dbFile})`);
    if (values.open) {
      spawn('cmd.exe', ['/d', '/c', 'start', '""', `${base}.html`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    return 0;
  } finally {
    store?.close();
    if (!values.keep) tree.cleanup();
  }
}

process.exitCode = await main();
