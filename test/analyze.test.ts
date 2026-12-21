// Escenario sintético con las lecciones de las limpiezas anteriores:
// 1) una «copia vieja de build» con JDK y Gradle que un script nombra,
// 2) un node_modules destino de una junction de otro worktree,
// 3) una sesión de agente activa en otro repo,
// 4) archivos chicos y enlaces duros (cubierto en el escáner),
// 5) artifacts/ como evidencia, incluso con worktrees adentro.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { analyzeSnapshot, totalFreeable } from '../src/classify/analyze.ts';
import type { Analysis, Candidate } from '../src/classify/types.ts';
import { encodeClaudeProject } from '../src/repos/sessions.ts';
import { takeSnapshot } from '../src/scan/snapshot.ts';
import { Store } from '../src/store/db.ts';
import { pathKey } from '../src/util/paths.ts';
import { TempTree } from './helpers/tree.ts';

const MiB = 1024 ** 2;
const DAY = 86_400_000;

describe('análisis por repositorio', () => {
  let tree: TempTree;
  let store: Store;
  let analysis: Analysis;
  const now = Date.now();
  const old = new Date(now - 60 * DAY);

  const find = (relative: string): Candidate | undefined =>
    analysis.candidates.find((candidate) => pathKey(candidate.path) === pathKey(tree.path(relative)));
  const reasonsOf = (candidate: Candidate | undefined): string => (candidate?.reasons ?? []).map((reason) => reason.text).join(' | ');

  before(async () => {
    tree = TempTree.create();
    tree.gitDate = old.toISOString();
    const apk = Buffer.alloc(Math.round(1.5 * MiB), 7);

    // Repo principal «app».
    tree.file('repos\\app\\package.json', '{"name":"app"}');
    tree.file('repos\\app\\package-lock.json', '{}');
    tree.file('repos\\app\\.gitignore', 'node_modules\ndist/\n');
    tree.file('repos\\app\\src\\index.js', 'console.log(1)\n');
    tree.file('repos\\app\\scripts\\build.ps1', `$jdk = "${tree.path('copia-vieja-build', 'jdk-21')}"\n`);
    tree.file('repos\\app\\setup.json', JSON.stringify({ buildDir: tree.path('buildcopy-app') }, null, 2));
    tree.file(
      'repos\\app\\.criba.yml',
      [
        'version: 1',
        'evidence: [artifacts/**]',
        'discard:',
        `  - path: ${tree.path('buildcopy-app').replace(/\\/g, '/')}`,
        '    what: Copia de build fuera del repo',
        '    regenerate: npm run build',
        '    when:',
        '      copy_matches:',
        `        source: ${tree.path('buildcopy-app').replace(/\\/g, '/')}/**/*.apk`,
        '        copy: artifacts/**/*.apk',
        '',
      ].join('\n'),
    );
    tree.git('repos\\app', 'init', '-q');
    tree.git('repos\\app', 'add', '-A');
    tree.git('repos\\app', 'commit', '-q', '-m', 'inicial');
    tree.file('repos\\app\\node_modules\\dep\\index.js', 2 * MiB);
    tree.file('repos\\app\\dist\\bundle.js', 2 * MiB);
    tree.file('repos\\app\\artifacts\\releases\\app-release.apk', apk.toString('latin1'));
    fs.writeFileSync(tree.path('repos', 'app', 'artifacts', 'releases', 'app-release.apk'), apk);
    tree.file('repos\\app\\artifacts\\logs\\build.log', 'BUILD OK\n');

    // Lección 1: carpeta externa con JDK y Gradle, nombrada por scripts/build.ps1.
    tree.file('copia-vieja-build\\jdk-21\\bin\\java.exe', Math.round(1.5 * MiB));
    tree.file('copia-vieja-build\\jdk-21\\release', 'JAVA_VERSION="21"\n');
    tree.file('copia-vieja-build\\gradle-home\\caches\\modules.bin', 2 * MiB);
    tree.dir('copia-vieja-build\\gradle-home\\wrapper\\dists');

    // Copia de build descartable: el APK coincide por SHA-256 con artifacts.
    tree.dir('buildcopy-app\\outputs');
    fs.writeFileSync(tree.path('buildcopy-app', 'outputs', 'app-release.apk'), apk);

    // Worktree integrado, con node_modules como junction al del repo principal (lección 2).
    tree.git('repos\\app', 'worktree', 'add', '-q', '-b', 'feature-a', tree.path('worktrees', 'wt-merged'));
    tree.junction('worktrees\\wt-merged\\node_modules', tree.path('repos', 'app', 'node_modules'));
    // Worktree con trabajo sin integrar y cambios sin commitear.
    tree.git('repos\\app', 'worktree', 'add', '-q', '-b', 'feature-b', tree.path('worktrees', 'wt-open'));
    tree.file('worktrees\\wt-open\\nuevo.txt', 'trabajo');
    tree.git('worktrees\\wt-open', 'add', 'nuevo.txt');
    tree.git('worktrees\\wt-open', 'commit', '-q', '-m', 'trabajo sin integrar');
    tree.file('worktrees\\wt-open\\borrador.txt', 'sin commitear');
    // Worktree integrado pero dentro de artifacts (lección 5).
    tree.git('repos\\app', 'worktree', 'add', '-q', '-b', 'eval', tree.path('repos', 'app', 'artifacts', 'eval-worktrees', 'wt-eval'));

    // Repo viejo sin lockfile: su node_modules se puede borrar (riesgo medio).
    tree.file('repos\\viejo\\package.json', '{"name":"viejo"}');
    tree.git('repos\\viejo', 'init', '-q');
    tree.git('repos\\viejo', 'add', '-A');
    tree.git('repos\\viejo', 'commit', '-q', '-m', 'inicial');
    tree.file('repos\\viejo\\node_modules\\lib\\index.js', 3 * MiB);
    // Un README que menciona una caché (referencia débil) y un script de ejemplo ignorado por .criba.yml.
    tree.file('repos\\viejo\\README.md', `Los modelos de prueba se bajan en ${tree.path('home', '.cache', 'notas')}.\n`);
    tree.file('repos\\viejo\\docs\\ejemplo.ps1', `Remove-Item "${tree.path('home', '.cache', 'modelos')}"\n`);
    tree.file('repos\\viejo\\.criba.yml', 'version: 1\nignore_references: [docs/**]\n');

    // Repo con una sesión de Claude Code reciente (lección 3).
    tree.file('repos\\activo\\package.json', '{"name":"activo"}');
    tree.file('repos\\activo\\package-lock.json', '{}');
    tree.git('repos\\activo', 'init', '-q');
    tree.git('repos\\activo', 'add', '-A');
    tree.git('repos\\activo', 'commit', '-q', '-m', 'inicial');
    tree.file('repos\\activo\\node_modules\\lib\\index.js', 2 * MiB);

    // Usuario y sistema simulados.
    tree.file('home\\AppData\\Local\\npm-cache\\_cacache\\content.bin', 2 * MiB);
    tree.file('home\\AppData\\Local\\Temp\\viejo.tmp', 2 * MiB);
    tree.file('home\\AppData\\Local\\Temp\\nuevo.tmp', 'recién creado');
    tree.file('home\\AppData\\Local\\Docker\\wsl\\disk\\docker_data.vhdx', 2 * MiB);
    tree.file('home\\Downloads\\setup-viejo.exe', 2 * MiB);
    tree.file('home\\.cache\\toolchain\\jdk\\bin\\java.exe', Math.round(1.5 * MiB));
    tree.file('home\\.cache\\toolchain\\jdk\\release', 'JAVA_VERSION="17"\n');
    tree.file('home\\.cache\\modelos\\modelo.bin', 2 * MiB);
    tree.file('home\\.cache\\notas\\datos.bin', 2 * MiB);
    tree.file('home\\.vscode\\extensions\\ext\\package.json', '{}');
    tree.file('home\\.vscode\\extensions\\ext\\node_modules\\x\\index.js', 2 * MiB);

    // Todo viejo, salvo lo que tiene que parecer reciente.
    for (const relative of ['repos', 'worktrees', 'copia-vieja-build', 'buildcopy-app', 'home']) tree.age(relative, old);
    const recent = new Date(now - 2 * 3_600_000);
    fs.utimesSync(tree.path('home', 'AppData', 'Local', 'Temp', 'nuevo.tmp'), recent, recent);
    const session = tree.file(`home\\.claude\\projects\\${encodeClaudeProject(tree.path('repos', 'activo'))}\\s.jsonl`, '{}\n');
    fs.utimesSync(session, recent, recent);

    store = Store.open(tree.path('datos', 'criba.db'));
    const { snapshot } = await takeSnapshot(store, { root: tree.root, minDirBytes: MiB, minFileBytes: 100 * MiB, knownChildren: [] });
    const home = tree.path('home');
    analysis = await analyzeSnapshot(store, snapshot, {
      now,
      home,
      env: {
        USERPROFILE: home,
        LOCALAPPDATA: tree.path('home', 'AppData', 'Local'),
        APPDATA: tree.path('home', 'AppData', 'Roaming'),
        OneDrive: '',
        OneDriveConsumer: '',
        OneDriveCommercial: '',
      },
      environmentRefs: [
        {
          path: tree.path('home', '.cache', 'toolchain', 'jdk'),
          kind: 'variable',
          source: 'variable JAVA_HOME (usuario)',
          line: null,
          excerpt: 'JAVA_HOME=…',
        },
        { path: tree.path('home', 'AppData', 'Local', 'Temp'), kind: 'variable', source: 'variable TEMP (usuario)', line: null, excerpt: '' },
        {
          path: tree.path('home', 'AppData', 'Local', 'npm-cache'),
          kind: 'variable',
          source: 'variable npm_config_cache (usuario)',
          line: null,
          excerpt: '',
        },
      ],
      userConfigRefs: [],
      minCandidateBytes: 0,
    });
    analysis.id = store.saveAnalysis(analysis);
  });

  after(() => {
    store?.close();
    tree?.cleanup();
  });

  it('agrupa worktrees con su repo principal', () => {
    const app = analysis.groups.find((group) => group.title === 'app');
    assert.ok(app, analysis.groups.map((group) => group.title).join(', '));
    const kinds = app.members.map((member) => `${member.kind}:${member.root.split('\\').pop()}`).sort();
    assert.deepEqual(kinds, ['main:app', 'worktree:wt-eval', 'worktree:wt-merged', 'worktree:wt-open']);
    assert.equal(app.rulesFile?.endsWith('.criba.yml'), true);
    assert.deepEqual(app.rulesErrors, []);
    assert.equal(analysis.groups.at(-1)?.title, 'Sistema y usuario');
  });

  it('lección 1: la carpeta externa con JDK y Gradle que nombra un script se conserva', () => {
    const external = find('copia-vieja-build');
    assert.ok(external, 'tiene que aparecer como carpeta externa del repo');
    assert.equal(external.groupKey, pathKey(tree.path('repos', 'app')));
    assert.equal(external.action, 'conservar');
    assert.equal(external.risk, 'alto');
    const text = reasonsOf(external);
    assert.match(text, /build\.ps1:1/);
    assert.match(text, /JDK de Java/);
  });

  it('una copia de build declarada en .criba.yml se descarta si el APK coincide por SHA-256', () => {
    const copy = find('buildcopy-app');
    assert.ok(copy);
    assert.equal(copy.ruleSource, 'proyecto');
    assert.equal(copy.action, 'borrar');
    assert.equal(copy.risk, 'bajo');
    assert.match(copy.copyOrEvidence ?? '', /SHA-256 verificado: 1 de 1/);
    assert.match(reasonsOf(copy), /setup\.json.*declara descartable/);
  });

  it('lección 2: el node_modules destino de una junction de otro worktree se conserva', () => {
    const modules = find('repos\\app\\node_modules');
    assert.ok(modules);
    assert.equal(modules.action, 'conservar');
    assert.match(reasonsOf(modules), /destino de la junction .*wt-merged\\node_modules/);
  });

  it('un worktree integrado y limpio se puede quitar con git worktree remove', () => {
    const merged = find('worktrees\\wt-merged');
    assert.ok(merged);
    assert.equal(merged.action, 'borrar', reasonsOf(merged));
    assert.equal(merged.command, `git worktree remove "${tree.path('worktrees', 'wt-merged')}"`);
    assert.match(reasonsOf(merged), /ya está integrada/);
    assert.match(reasonsOf(merged), /1 enlace hacia afuera; se quita sin tocar su destino/);
  });

  it('un worktree con trabajo sin integrar o sin commitear se conserva', () => {
    const open = find('worktrees\\wt-open');
    assert.ok(open);
    assert.equal(open.action, 'conservar');
    assert.match(reasonsOf(open), /no está integrada/);
    assert.match(reasonsOf(open), /sin commitear/);
  });

  it('lección 5: artifacts es evidencia, aunque adentro haya un worktree integrado', () => {
    const evidence = find('repos\\app\\artifacts');
    assert.ok(evidence);
    assert.equal(evidence.copyOrEvidence, 'evidencia');
    assert.equal(evidence.action, 'conservar');
    const inside = find('repos\\app\\artifacts\\eval-worktrees\\wt-eval');
    assert.ok(inside);
    assert.equal(inside.action, 'conservar');
    assert.match(reasonsOf(inside), /dentro de la evidencia/);
  });

  it('las salidas de build ignoradas por git y sin actividad se pueden borrar', () => {
    const dist = find('repos\\app\\dist');
    assert.ok(dist);
    assert.equal(dist.ruleId, 'build-output');
    assert.equal(dist.action, 'borrar');
    assert.equal(dist.risk, 'bajo');
  });

  it('node_modules de un proyecto sin actividad y sin lockfile: borrar con riesgo medio', () => {
    const modules = find('repos\\viejo\\node_modules');
    assert.ok(modules);
    assert.equal(modules.action, 'borrar');
    assert.equal(modules.risk, 'medio');
    assert.match(reasonsOf(modules), /no tiene lockfile/);
  });

  it('lección 3: con una sesión de agente reciente en el repo, se conserva', () => {
    const modules = find('repos\\activo\\node_modules');
    assert.ok(modules);
    assert.equal(modules.action, 'conservar');
    assert.match(reasonsOf(modules), /Sesión de Claude Code/);
  });

  it('cachés y temporales del sistema, con su comando oficial', () => {
    const npm = find('home\\AppData\\Local\\npm-cache');
    assert.equal(npm?.action, 'borrar');
    assert.equal(npm?.risk, 'bajo');
    assert.equal(npm?.command, 'npm cache clean --force');
    assert.equal(npm?.groupKey, 'sistema');

    const temp = find('home\\AppData\\Local\\Temp');
    assert.equal(temp?.scope, 'old-entries');
    assert.deepEqual(temp?.entries?.map((entry) => entry.split('\\').pop()), ['viejo.tmp']);

    const installer = find('home\\Downloads\\setup-viejo.exe');
    assert.equal(installer?.scope, 'file');
    assert.equal(installer?.risk, 'medio');

    const docker = find('home\\AppData\\Local\\Docker\\wsl\\disk');
    assert.equal(docker?.action, 'conservar');
    assert.match(docker?.note ?? '', /docker system prune/);
  });

  it('una caché que nombra una variable de entorno y contiene un JDK se conserva', () => {
    const toolchain = find('home\\.cache\\toolchain');
    assert.ok(toolchain);
    assert.equal(toolchain.action, 'conservar');
    assert.match(reasonsOf(toolchain), /JAVA_HOME/);
    const models = find('home\\.cache\\modelos');
    assert.equal(models?.action, 'borrar');
    assert.equal(models?.risk, 'medio');
  });

  it('una variable que apunta a Temp o a una caché con comando oficial no impide limpiarlas', () => {
    assert.equal(find('home\\AppData\\Local\\Temp')?.action, 'borrar');
    const npm = find('home\\AppData\\Local\\npm-cache');
    assert.equal(npm?.action, 'borrar');
    assert.match(reasonsOf(npm), /npm_config_cache.*comando oficial/);
  });

  it('una mención en documentación sube el riesgo sin bloquear; ignore_references la descarta', () => {
    const notes = find('home\\.cache\\notas');
    assert.equal(notes?.action, 'borrar');
    assert.equal(notes?.risk, 'medio');
    assert.match(reasonsOf(notes), /documentación o en evidencia: .*README\.md:1/);
    assert.ok(analysis.warnings.some((warning) => /Una referencia se ignoró/.test(warning)), analysis.warnings.join('\n'));
    assert.doesNotMatch(reasonsOf(find('home\\.cache\\modelos')), /ejemplo\.ps1/);
  });

  it('no propone dependencias de herramientas (extensiones de VS Code)', () => {
    assert.equal(find('home\\.vscode\\extensions\\ext\\node_modules'), undefined);
  });

  it('el total de bajo riesgo no cuenta dos veces lo anidado y el análisis se guarda', () => {
    const low = analysis.candidates.filter((candidate) => candidate.risk === 'bajo' && candidate.action === 'borrar');
    assert.ok(totalFreeable(low) > 0);
    const saved = store.getAnalysis(analysis.id ?? 0);
    assert.equal(saved?.candidates.length, analysis.candidates.length);
    assert.equal(saved?.groups.length, analysis.groups.length);
    const ids = new Set(analysis.candidates.map((candidate) => candidate.id));
    assert.equal(ids.size, analysis.candidates.length, 'ids únicos');
  });
});

describe('protecciones y reglas ajustadas con uso real', () => {
  let tree: TempTree;
  let store: Store;
  let analysis: Analysis;
  const now = Date.now();
  const old = new Date(now - 60 * DAY);

  const find = (relative: string): Candidate | undefined =>
    analysis.candidates.find((candidate) => pathKey(candidate.path) === pathKey(tree.path(relative)));
  const reasonsOf = (candidate: Candidate | undefined): string => (candidate?.reasons ?? []).map((reason) => reason.text).join(' | ');

  before(async () => {
    tree = TempTree.create();
    tree.gitDate = old.toISOString();

    // Repo principal en una rama de trabajo, con un worktree en la rama principal (main)
    // y otro worktree integrado pero dentro de \orca\workspaces\.
    tree.file('repos\\web\\package.json', '{"name":"web"}');
    tree.git('repos\\web', 'init', '-q');
    tree.git('repos\\web', 'add', '-A');
    tree.git('repos\\web', 'commit', '-q', '-m', 'inicial');
    tree.git('repos\\web', 'checkout', '-q', '-b', 'desarrollo');
    tree.git('repos\\web', 'worktree', 'add', '-q', tree.path('worktrees', 'wt-main'), 'main');
    tree.git('repos\\web', 'worktree', 'add', '-q', '-b', 'listo', tree.path('home', 'orca', 'workspaces', 'web', 'sala'), 'main');

    // Cachés reales: Electron Partitions, Crashpad, editor derivado, pnpm-cache y actualizadores.
    tree.file('home\\AppData\\Roaming\\NotasApp\\Partitions\\notas\\Service Worker\\CacheStorage\\blob.bin', 2 * MiB);
    tree.file('home\\AppData\\Roaming\\NotasApp\\Partitions\\notas\\Cache\\c.bin', 2 * MiB);
    tree.file('home\\AppData\\Roaming\\NotasApp\\Partitions\\notas\\IndexedDB\\datos.ldb', 2 * MiB);
    tree.file('home\\AppData\\Roaming\\NotasApp\\Partitions\\notas\\Local Storage\\leveldb.log', 2 * MiB);
    tree.file('home\\AppData\\Roaming\\NotasApp\\Crashpad\\reports\\fallo.dmp', 2 * MiB);
    tree.file('home\\AppData\\Roaming\\Antigravity IDE\\CachedData\\v8.bin', 2 * MiB);
    tree.file('home\\AppData\\Local\\pnpm-cache\\metadata-v1.3\\index.json', 2 * MiB);
    tree.file('home\\AppData\\Local\\app-vieja-updater\\installer.exe', 2 * MiB);
    tree.file('home\\AppData\\Local\\app-nueva-updater\\installer.exe', 2 * MiB);

    for (const relative of ['repos', 'worktrees', 'home']) tree.age(relative, old);
    const recent = new Date(now - 2 * 3_600_000);
    fs.utimesSync(tree.path('home', 'AppData', 'Local', 'app-nueva-updater', 'installer.exe'), recent, recent);

    store = Store.open(tree.path('datos', 'criba.db'));
    const { snapshot } = await takeSnapshot(store, { root: tree.root, minDirBytes: MiB, minFileBytes: 100 * MiB, knownChildren: [] });
    const home = tree.path('home');
    analysis = await analyzeSnapshot(store, snapshot, {
      now,
      home,
      env: {
        USERPROFILE: home,
        LOCALAPPDATA: tree.path('home', 'AppData', 'Local'),
        APPDATA: tree.path('home', 'AppData', 'Roaming'),
        OneDrive: '',
        OneDriveConsumer: '',
        OneDriveCommercial: '',
      },
      environmentRefs: [],
      userConfigRefs: [],
      minCandidateBytes: 0,
      minListBytes: 0,
    });
  });

  after(() => {
    store?.close();
    tree?.cleanup();
  });

  it('un worktree en la rama principal se conserva con motivo claro (no dice que no está integrada en sí misma)', () => {
    const wtMain = find('worktrees\\wt-main');
    assert.ok(wtMain);
    assert.equal(wtMain.action, 'conservar');
    assert.equal(wtMain.risk, 'alto');
    assert.equal(wtMain.what, 'Worktree en la rama principal');
    assert.match(reasonsOf(wtMain), /Está en la rama principal \(main\)/);
    assert.doesNotMatch(reasonsOf(wtMain), /no está integrada en main/);
  });

  it('un worktree integrado que gestiona Orca sube a riesgo medio', () => {
    const orcaWt = find('home\\orca\\workspaces\\web\\sala');
    assert.ok(orcaWt);
    assert.equal(orcaWt.action, 'borrar', reasonsOf(orcaWt));
    assert.equal(orcaWt.risk, 'medio');
    assert.match(reasonsOf(orcaWt), /Lo gestiona Orca/);
  });

  it('detecta cachés de Electron en Partitions y Crashpad sin tocar IndexedDB ni Local Storage', () => {
    const sw = find('home\\AppData\\Roaming\\NotasApp\\Partitions\\notas\\Service Worker\\CacheStorage');
    assert.equal(sw?.ruleId, 'electron-cache');
    assert.equal(sw?.risk, 'medio');
    assert.equal(sw?.action, 'borrar');
    assert.equal(find('home\\AppData\\Roaming\\NotasApp\\Partitions\\notas\\Cache')?.ruleId, 'electron-cache');
    assert.equal(find('home\\AppData\\Roaming\\NotasApp\\Crashpad\\reports')?.ruleId, 'electron-cache');
    assert.equal(find('home\\AppData\\Roaming\\NotasApp\\Partitions\\notas\\IndexedDB'), undefined);
    assert.equal(find('home\\AppData\\Roaming\\NotasApp\\Partitions\\notas\\Local Storage'), undefined);
  });

  it('cubre Antigravity IDE con protección de proceso y detecta pnpm-cache', () => {
    const ide = find('home\\AppData\\Roaming\\Antigravity IDE\\CachedData');
    assert.equal(ide?.ruleId, 'vscode-cache');
    assert.equal(ide?.risk, 'bajo');
    assert.ok(ide?.processes.includes('Antigravity IDE.exe'));

    const pnpmCache = find('home\\AppData\\Local\\pnpm-cache');
    assert.equal(pnpmCache?.ruleId, 'pnpm-cache');
    assert.equal(pnpmCache?.risk, 'bajo');
    assert.equal(pnpmCache?.action, 'borrar');
  });

  it('un actualizador (*-updater) reciente se conserva y uno con más de 30 días sale en riesgo medio', () => {
    const fresh = find('home\\AppData\\Local\\app-nueva-updater');
    assert.ok(fresh);
    assert.equal(fresh.action, 'conservar');
    assert.equal(fresh.ruleId, 'electron-updater');

    const stale = find('home\\AppData\\Local\\app-vieja-updater');
    assert.ok(stale);
    assert.equal(stale.action, 'borrar', reasonsOf(stale));
    assert.equal(stale.risk, 'medio');
  });
});
