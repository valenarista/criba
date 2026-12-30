// criba delete, solo sobre árboles sintéticos en carpetas temporales: junctions adentro y desde
// afuera, archivos abiertos, reservas de otras sesiones, hashes que no coinciden, worktrees,
// entradas viejas de Temp, cortes a mitad, la guarda final y el modo --plan.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { analyzeSnapshot } from '../src/classify/analyze.ts';
import type { Analysis, Candidate, GroupSummary } from '../src/classify/types.ts';
import { main } from '../src/cli.ts';
import { memoryIo } from '../src/cli/io.ts';
import { freshnessError, NOT_INTERACTIVE } from '../src/commands/delete.ts';
import { executeVerified } from '../src/delete/execute.ts';
import { readJournal } from '../src/delete/journal.ts';
import { lockRenamed, Locks } from '../src/delete/locks.ts';
import { removeLink } from '../src/delete/measure.ts';
import { mentionsPath, processesUsing } from '../src/delete/processes.ts';
import { runDeleteSession, selectCandidates, type DeleteSessionOptions, type Prompt } from '../src/delete/session.ts';
import { verifyCandidate } from '../src/delete/verify.ts';
import { takeSnapshot } from '../src/scan/snapshot.ts';
import { Store, type SnapshotRow } from '../src/store/db.ts';
import { pathKey } from '../src/util/paths.ts';
import { runInPseudoTty } from './helpers/pty.ts';
import { TempTree } from './helpers/tree.ts';

const MiB = 1024 ** 2;
const DAY = 86_400_000;

function scripted(answers: string[]): Prompt & { asked: string[] } {
  const asked: string[] = [];
  const prompt = async (question: string): Promise<string | null> => {
    asked.push(question);
    return answers.length > 0 ? (answers.shift() as string) : null;
  };
  return Object.assign(prompt, { asked });
}

function candidate(id: string, candidatePath: string, extra: Partial<Candidate> = {}): Candidate {
  return {
    id,
    path: candidatePath,
    scope: 'dir',
    groupKey: 'sistema',
    ruleId: 'prueba',
    ruleSource: 'general',
    what: 'Carpeta de prueba',
    regenerates: 'Sí.',
    risk: 'bajo',
    action: 'borrar',
    copyOrEvidence: null,
    reasons: [],
    disk: 0,
    freeable: 0,
    files: 0,
    newestMtime: null,
    maxPathLength: candidatePath.length,
    command: null,
    shell: 'cmd',
    note: null,
    processes: [],
    activityMatters: true,
    ...extra,
  };
}

function repoGroup(root: string, worktrees: string[] = []): GroupSummary {
  const member = (memberRoot: string, kind: 'main' | 'worktree') => ({
    root: memberRoot,
    kind,
    branch: null,
    merged: null,
    dirtyFiles: null,
    unpushed: null,
    lastCommitAt: null,
    outsideScan: false,
    missing: false,
    gitErrors: [],
  });
  return {
    key: pathKey(root),
    kind: 'repo',
    title: path.basename(root),
    root,
    members: [member(root, 'main'), ...worktrees.map((wt) => member(wt, 'worktree'))],
    agents: { claude: false, codex: false, claudeLastActivity: null, codexLastActivity: null, evidence: [] },
    rulesFile: null,
    rulesErrors: [],
    externalPaths: [],
  };
}

const systemGroup: GroupSummary = { ...repoGroup('C:\\nada'), key: 'sistema', kind: 'sistema', title: 'Sistema y usuario', root: null, members: [] };

describe('criba delete sobre un análisis real', () => {
  let tree: TempTree;
  let store: Store;
  let snapshot: SnapshotRow;
  let analysis: Analysis;
  const now = Date.now();
  const old = new Date(now - 60 * DAY);

  before(async () => {
    tree = TempTree.create();
    tree.gitDate = old.toISOString();
    tree.file('compartido\\importante.txt', 'no se borra');
    tree.file('repos\\app\\package.json', '{"name":"app"}');
    tree.file('repos\\app\\package-lock.json', '{}');
    tree.file('repos\\app\\.gitignore', 'node_modules\n');
    tree.file('repos\\app\\src\\index.js', 'console.log(1)\n');
    tree.git('repos\\app', 'init', '-q');
    tree.git('repos\\app', 'add', '-A');
    tree.git('repos\\app', 'commit', '-q', '-m', 'inicial');
    tree.file('repos\\app\\node_modules\\dep\\index.js', 2 * MiB);
    tree.junction('repos\\app\\node_modules\\enlazado', tree.path('compartido'));
    tree.git('repos\\app', 'worktree', 'add', '-q', '-b', 'feature-a', tree.path('worktrees', 'wt-merged'));
    tree.junction('worktrees\\wt-merged\\node_modules', tree.path('compartido'));
    for (const dir of ['repos\\app', 'worktrees\\wt-merged', 'compartido']) tree.age(dir, old);

    store = Store.open(tree.path('datos', 'criba.db'));
    ({ snapshot } = await takeSnapshot(store, { root: tree.root, minDirBytes: MiB, minFileBytes: 100 * MiB, knownChildren: [] }));
    const home = tree.dir('home');
    analysis = await analyzeSnapshot(store, snapshot, {
      now,
      home,
      env: { USERPROFILE: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming') },
      environmentRefs: [],
      userConfigRefs: [],
      minCandidateBytes: MiB,
    });
    analysis.id = store.saveAnalysis(analysis);
  });

  after(() => {
    store?.close();
    tree?.cleanup();
  });

  it('borra node_modules y el worktree integrado sin tocar el destino de sus junctions', async () => {
    const nodeModules = analysis.candidates.find((item) => pathKey(item.path) === pathKey(tree.path('repos', 'app', 'node_modules')));
    const worktree = analysis.candidates.find((item) => pathKey(item.path) === pathKey(tree.path('worktrees', 'wt-merged')));
    assert.equal(nodeModules?.action, 'borrar', JSON.stringify(nodeModules?.reasons));
    assert.equal(worktree?.action, 'borrar', JSON.stringify(worktree?.reasons));

    const io = memoryIo();
    const prompt = scripted(['s', 's']);
    const result = await runDeleteSession({
      store,
      snapshot,
      analysis,
      io,
      dataDir: tree.path('datos'),
      plan: false,
      ids: [nodeModules?.id ?? '', worktree?.id ?? ''],
      prompt,
      home: tree.path('home'),
      listProcesses: async () => [],
      agentActivity: async () => [],
    });
    const output = io.stdout.join('\n');
    assert.deepEqual(result.items.map((item) => item.result), ['borrado', 'borrado'], output);
    assert.equal(fs.existsSync(tree.path('repos', 'app', 'node_modules')), false);
    assert.equal(fs.existsSync(tree.path('worktrees', 'wt-merged')), false);
    assert.equal(fs.readFileSync(tree.path('compartido', 'importante.txt'), 'utf8'), 'no se borra');
    assert.doesNotMatch(tree.git('repos\\app', 'worktree', 'list'), /wt-merged/);
    assert.match(output, /git -C ".*app" worktree remove/);

    const journal = readJournal(tree.path('datos'));
    assert.deepEqual(journal.map((entry) => entry.result), ['borrado', 'borrado']);
    assert.ok(journal.every((entry) => entry.linksRemoved.length === 1 && pathKey(entry.linksRemoved[0]?.target ?? '') === pathKey(tree.path('compartido'))));
    assert.deepEqual(fs.readdirSync(tree.path('datos', 'locks')), [], 'se sueltan las reservas');
  });
});

describe('criba delete: comprobaciones y casos límite', () => {
  let tree: TempTree;
  let store: Store;
  let snapshot: SnapshotRow;
  let dataDir: string;
  let appRoot: string;
  const old = new Date(Date.now() - 60 * DAY);

  const session = (candidates: Candidate[], extra: Partial<DeleteSessionOptions> = {}) => {
    const io = memoryIo();
    const analysis: Analysis = {
      id: 1,
      snapshotId: snapshot.id,
      root: snapshot.root,
      createdAt: Date.now(),
      groups: [repoGroup(appRoot, [tree.path('worktrees', 'wt-sucio')]), systemGroup],
      candidates,
      warnings: [],
      stats: { references: 0, filesRead: 0, skippedCloud: 0, repos: 1, durationMs: 0 },
    };
    const run = runDeleteSession({
      store,
      snapshot,
      analysis,
      io,
      dataDir,
      plan: false,
      home: tree.path('home'),
      listProcesses: async () => [],
      agentActivity: async () => [],
      ...extra,
    });
    return { io, run, text: () => io.stdout.join('\n') };
  };

  before(async () => {
    tree = TempTree.create();
    tree.gitDate = old.toISOString();
    dataDir = tree.path('datos');
    appRoot = tree.path('repos', 'app');
    tree.file('repos\\app\\README.md', '# app\n');
    tree.git('repos\\app', 'init', '-q');
    tree.git('repos\\app', 'add', '-A');
    tree.git('repos\\app', 'commit', '-q', '-m', 'inicial');
    tree.git('repos\\app', 'worktree', 'add', '-q', '-b', 'sucia', tree.path('worktrees', 'wt-sucio'));
    tree.file('worktrees\\wt-sucio\\sin-versionar.txt', 'trabajo');

    tree.file('destino-nm\\dep\\index.js', 'x');
    tree.junction('otro\\node_modules', tree.path('destino-nm'));
    tree.file('abierto\\log.txt', 'x');
    tree.file('reservado\\a.bin', 'x');
    tree.file('build\\app.apk', 'version nueva');
    tree.file('artifacts\\app.apk', 'version vieja');
    tree.file('cambiado\\a.txt', 'x');
    tree.file('medio\\a.bin', 1024);
    tree.file('medio-veredicto\\a.bin', 1024);
    tree.file('en-uso-proceso\\bin\\tool.exe', 'x');
    tree.file('roto\\interno\\bloqueado.txt', 'x');
    tree.file('cache\\uno.bin', 1024);
    tree.file('cache\\dos.bin', 1024);
    tree.file('instalador.msi', 4096);
    tree.file('salir\\a.txt', 'x');
    tree.file('temp\\viejo-dir\\a.tmp', 2048);
    tree.file('temp\\viejo.tmp', 2048);
    tree.file('temp\\recien.tmp', 2048);
    tree.age('', old);

    store = Store.open(tree.path('datos', 'criba.db'));
    ({ snapshot } = await takeSnapshot(store, { root: tree.root, minDirBytes: MiB, minFileBytes: 100 * MiB, knownChildren: [] }));
    // Después de la foto: algo cambia.
    fs.writeFileSync(tree.path('cambiado', 'a.txt'), 'nuevo');
    fs.writeFileSync(tree.path('temp', 'recien.tmp'), 'nuevo');
  });

  after(() => {
    store?.close();
    tree?.cleanup();
  });

  it('sin terminal interactiva se niega y --plan no escribe nada', async () => {
    const io = memoryIo();
    assert.equal(await main(['delete'], io), 2);
    assert.equal(io.stderr.join('\n'), NOT_INTERACTIVE);

    const plan = session([candidate('c00000001', tree.path('salir'))], { plan: true });
    const result = await plan.run;
    assert.equal(result.items[0]?.result, 'se puede borrar', plan.text());
    assert.match(plan.text(), /criba delete c00000001/);
    assert.ok(fs.existsSync(tree.path('salir', 'a.txt')));
    assert.equal(fs.existsSync(path.join(dataDir, 'diario.jsonl')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'locks')), false);
  });

  it('una junction de afuera que apunta adentro bloquea el borrado', async () => {
    const { run, text } = session([candidate('c00000002', tree.path('destino-nm'))], { prompt: scripted(['s']) });
    const result = await run;
    assert.equal(result.items[0]?.result, 'bloqueado');
    assert.match(text(), /Es destino de la junction .*otro\\node_modules/);
    assert.ok(fs.existsSync(tree.path('destino-nm', 'dep', 'index.js')));
  });

  it('con un archivo abierto adentro la sonda falla y no se toca nada', async () => {
    const fd = fs.openSync(tree.path('abierto', 'log.txt'), 'r+');
    try {
      const { run, text } = session([candidate('c00000003', tree.path('abierto'))], { prompt: scripted(['s']) });
      const result = await run;
      assert.equal(result.items[0]?.result, 'en uso', text());
      assert.match(text(), /No se pudo renombrar \(EPERM\)/);
    } finally {
      fs.closeSync(fd);
    }
    assert.ok(fs.existsSync(tree.path('abierto', 'log.txt')));
    assert.equal(fs.existsSync(tree.path('abierto.criba-borrando')), false);
  });

  it('respeta la reserva de otra sesión viva y quita las de procesos que ya no existen', async () => {
    const locksDir = tree.dir('datos\\locks');
    fs.writeFileSync(path.join(locksDir, 'ajena.lock'), JSON.stringify({ pid: process.ppid, session: 'otra', path: tree.path('reservado'), createdAt: Date.now() }));
    fs.writeFileSync(path.join(locksDir, 'vieja.lock'), JSON.stringify({ pid: 999_999, session: 'muerta', path: tree.path('nada'), createdAt: 1 }));
    const { run, text } = session([candidate('c00000004', tree.path('reservado', 'a.bin'), { scope: 'file' })], { prompt: scripted(['s']) });
    const result = await run;
    assert.equal(result.items[0]?.result, 'bloqueado');
    assert.match(text(), /Otra sesión de Criba la reservó \(pid \d+/);
    assert.match(text(), /Se quitó una reserva vieja/);
    assert.deepEqual(fs.readdirSync(locksDir), ['ajena.lock']);
    fs.rmSync(path.join(locksDir, 'ajena.lock'));
  });

  it('las reservas anidadas se excluyen entre sesiones', () => {
    const mine = new Locks(dataDir, 'una');
    const first = mine.acquire(tree.path('anidado'));
    assert.ok('lock' in first);
    const other = new Locks(dataDir, 'otra', process.ppid);
    const second = other.acquire(tree.path('anidado', 'adentro'));
    assert.ok('holder' in second && second.holder.session === 'una');
    if ('lock' in first) mine.release(first.lock);
    const third = other.acquire(tree.path('anidado', 'adentro'));
    assert.ok('lock' in third);
    if ('lock' in third) other.release(third.lock);
  });

  it('un hash que no coincide bloquea; también los cambios desde la foto y un proceso adentro', async () => {
    const copy = candidate('c00000005', tree.path('build'), {
      copyMatches: { source: tree.path('build', '*.apk'), copy: tree.path('artifacts', '*.apk') },
    });
    const changed = candidate('c00000006', tree.path('cambiado'));
    const used = candidate('c00000007', tree.path('en-uso-proceso'));
    const processes = async () => [{ pid: 4242, name: 'tool.exe', path: tree.path('en-uso-proceso', 'bin', 'tool.exe'), commandLine: null }];
    const { run, text } = session([copy, changed, used], { listProcesses: processes, prompt: scripted([]) });
    const result = await run;
    assert.deepEqual(result.items.map((item) => item.result), ['bloqueado', 'bloqueado', 'bloqueado'], text());
    assert.match(text(), /copy_matches: SHA-256: 0 de 1/);
    assert.match(text(), /Cambió desde la foto/);
    assert.match(text(), /En uso: tool\.exe \(pid 4242, corre desde adentro\)/);
    for (const dir of ['build', 'cambiado', 'en-uso-proceso']) assert.ok(fs.existsSync(tree.path(dir)));
  });

  it('un worktree con archivos sin versionar no se borra', async () => {
    const worktree = candidate('c00000008', tree.path('worktrees', 'wt-sucio'), { ruleId: 'merged-worktree', groupKey: pathKey(appRoot) });
    const { run, text } = session([worktree], { prompt: scripted(['s']) });
    const result = await run;
    assert.equal(result.items[0]?.result, 'bloqueado');
    assert.match(text(), /con cambios sin commitear/);
    assert.ok(fs.existsSync(tree.path('worktrees', 'wt-sucio', 'sin-versionar.txt')));
  });

  it('la guarda final no deja borrar un repo ni algo que lo contenga', async () => {
    const { run, text } = session([candidate('c00000009', appRoot), candidate('c0000000a', tree.path('repos'))], { prompt: scripted([]) });
    const result = await run;
    assert.deepEqual(result.items.map((item) => item.result), ['bloqueado', 'bloqueado']);
    assert.match(text(), /Ruta protegida: Es el repo app/);
    assert.match(text(), /Ruta protegida: Contiene el repo app/);
  });

  it('riesgo medio pide escribir el nombre, salvo que el agente haya dicho «borrar»', async () => {
    store.saveVerdicts([
      { lote: 'l1', cid: 'c0000000c', path: tree.path('medio-veredicto'), verdict: 'borrar', reason: 'nadie la usa', checks: [], importedAt: Date.now(), source: null },
    ]);
    const medium = candidate('c0000000b', tree.path('medio'), { risk: 'medio' });
    const withVerdict = candidate('c0000000c', tree.path('medio-veredicto'), { risk: 'medio' });
    const wrong = session([medium, withVerdict], { prompt: scripted(['s', 'otra-cosa', 's']) });
    const result = await wrong.run;
    assert.deepEqual(result.items.map((item) => item.result), ['salteado', 'borrado'], wrong.text());
    assert.match(wrong.text(), /Es riesgo medio: confirmá escribiendo el nombre/);
    assert.doesNotMatch(wrong.text(), /agente del repo/);
    assert.match(wrong.text(), /No coincide: no se borra/);
    assert.ok(fs.existsSync(tree.path('medio', 'a.bin')));
    assert.equal(fs.existsSync(tree.path('medio-veredicto')), false);

    const repoMedium = candidate('c0000000b', tree.path('medio'), { risk: 'medio', groupKey: pathKey(appRoot) });
    const right = session([repoMedium], { prompt: scripted(['s', 'MEDIO']) });
    assert.equal((await right.run).items[0]?.result, 'borrado', right.text());
    assert.match(right.text(), /agente del repo no confirmó «borrar»/);
    assert.equal(fs.existsSync(tree.path('medio')), false);
  });

  it('comando oficial, archivo suelto y «q» para terminar', async () => {
    const command = candidate('c0000000d', tree.path('cache'), { command: `del /q "${tree.path('cache')}\\*.bin"`, activityMatters: false });
    const file = candidate('c0000000e', tree.path('instalador.msi'), { scope: 'file' });
    const quit = candidate('c0000000f', tree.path('salir'));
    const { run, text } = session([command, file, quit], { prompt: scripted(['s', 's', 'q']) });
    const result = await run;
    assert.deepEqual(result.items.map((item) => item.result), ['borrado', 'borrado', 'salteado'], text());
    assert.ok(result.quit);
    assert.deepEqual(fs.readdirSync(tree.path('cache')), []);
    assert.equal(fs.existsSync(tree.path('instalador.msi')), false);
    assert.ok(fs.existsSync(tree.path('salir', 'a.txt')));
  });

  it('en Temp borra solo las entradas viejas que siguen igual', async () => {
    const entries = ['viejo-dir', 'viejo.tmp', 'recien.tmp'].map((name) => tree.path('temp', name));
    const temp = candidate('c00000010', tree.path('temp'), { scope: 'old-entries', entries, activityMatters: false });
    const { run, text } = session([temp], { prompt: scripted(['s']) });
    const result = await run;
    assert.equal(result.items[0]?.result, 'parcial', text());
    assert.deepEqual(fs.readdirSync(tree.path('temp')), ['recien.tmp']);
    assert.match(text(), /cambió desde la foto/);
  });

  it('si el borrado se corta queda .criba-borrando y la sesión siguiente lo termina', async () => {
    const user = os.userInfo().username;
    const blocked = tree.path('roto', 'interno', 'bloqueado.txt');
    execFileSync('icacls', [blocked, '/deny', `${user}:(D)`], { stdio: 'ignore', windowsHide: true });
    const first = session([candidate('c00000011', tree.path('roto'))], { prompt: scripted(['s']) });
    const result = await first.run;
    const leftover = tree.path('roto.criba-borrando');
    assert.equal(result.items[0]?.result, 'fallo', first.text());
    assert.ok(fs.existsSync(leftover));
    assert.equal(fs.existsSync(tree.path('roto')), false, 'no se devuelve a su nombre');
    assert.match(first.text(), /el próximo criba delete ofrece terminarla/);

    execFileSync('icacls', [path.join(leftover, 'interno', 'bloqueado.txt'), '/remove:d', user], { stdio: 'ignore', windowsHide: true });
    const second = session([], { prompt: scripted(['s']) });
    await second.run;
    assert.match(second.text(), /Quedó a medio borrar: .*roto\.criba-borrando/);
    assert.equal(fs.existsSync(leftover), false);
    const last = readJournal(dataDir).at(-1);
    assert.equal(last?.method, 'terminar');
    assert.equal(last?.result, 'borrado');
  });

  it('--diario muestra lo último', async () => {
    const previous = process.env.CRIBA_HOME;
    process.env.CRIBA_HOME = dataDir;
    try {
      const io = memoryIo();
      assert.equal(await main(['delete', '--diario', '--limit', '3'], io), 0);
      assert.match(io.stdout.join('\n'), /Diario: .*diario\.jsonl \(3 de \d+/);
      assert.match(io.stdout.join('\n'), /terminar/);
    } finally {
      if (previous === undefined) delete process.env.CRIBA_HOME;
      else process.env.CRIBA_HOME = previous;
    }
  });
});

describe('criba delete: piezas', () => {
  it('selecciona solo «borrar», sin riesgo alto, bajo primero y por tamaño', () => {
    const analysis = {
      groups: [systemGroup],
      candidates: [
        candidate('c00000001', 'C:\\a', { risk: 'medio', freeable: 900 }),
        candidate('c00000002', 'C:\\b', { freeable: 10 }),
        candidate('c00000003', 'C:\\c', { freeable: 500 }),
        candidate('c00000004', 'C:\\d', { action: 'conservar', risk: 'alto', reasons: [{ kind: 'protección', text: 'La nombra x.ps1:3.' }] }),
        candidate('c00000005', 'C:\\e', { action: 'mover' }),
      ],
    } as unknown as Analysis;
    const all = selectCandidates(analysis, {});
    assert.deepEqual(all.selected.map((item) => item.id), ['c00000003', 'c00000002', 'c00000001']);
    assert.match(all.notes.join('\n'), /1 ítem es para mover/);
    const byId = selectCandidates(analysis, { ids: ['c00000004', 'c0000ffff'] });
    assert.deepEqual(byId.selected, []);
    assert.match(byId.notes.join('\n'), /c00000004 se conserva \(riesgo alto\): La nombra x\.ps1:3\. Criba no lo borra/);
    assert.match(byId.notes.join('\n'), /c0000ffff: no está en el análisis/);
    assert.deepEqual(selectCandidates(analysis, { risk: 'medio' }).selected.map((item) => item.id), ['c00000001']);
  });

  it('procesos: ruta completa, no un prefijo de otra carpeta', () => {
    assert.ok(mentionsPath('node C:\\repos\\app\\node_modules\\vite\\bin\\vite.js', 'C:\\repos\\app\\node_modules'));
    assert.ok(mentionsPath('"C:/Repos/App/node_modules"', 'C:\\repos\\app\\node_modules'));
    assert.ok(!mentionsPath('C:\\repos\\app\\node_modules2\\x.js', 'C:\\repos\\app\\node_modules'));
    const uses = processesUsing('C:\\cache', [
      { pid: 1, name: 'chrome.exe', path: 'C:\\Program Files\\chrome.exe', commandLine: null },
      { pid: 2, name: 'otro.exe', path: 'C:\\otro\\otro.exe', commandLine: 'otro.exe --data C:\\cache-vieja' },
    ], ['chrome.exe']);
    assert.deepEqual(uses.map((use) => use.pid), [1]);
  });

  it('la foto tiene que tener menos de 24 h', () => {
    const snapshot = { id: 7, root: 'C:\\', startedAt: 0, finishedAt: Date.now() - 25 * 3_600_000 } as SnapshotRow;
    assert.match(freshnessError(snapshot) ?? '', /menos de 24 h.*criba scan C:\\/s);
    assert.equal(freshnessError({ ...snapshot, finishedAt: Date.now() - 3_600_000 }), null);
  });
});

describe('criba delete: robustez (Temp, OneDrive, procesos, symlinks y pseudo-TTY)', () => {
  const trees: TempTree[] = [];
  const stores: Store[] = [];
  const trackTree = (tree: TempTree): TempTree => {
    trees.push(tree);
    return tree;
  };
  const trackStore = (store: Store): Store => {
    stores.push(store);
    return store;
  };

  after(() => {
    for (const store of stores) store.close();
    for (const tree of trees) tree.cleanup();
  });

  async function makeEnv(setup: (tree: TempTree, old: Date) => void) {
    const tree = trackTree(TempTree.create('criba-del-rob-'));
    const old = new Date(Date.now() - 60 * DAY);
    setup(tree, old);
    const dataDir = tree.path('datos');
    const store = trackStore(Store.open(tree.path('datos', 'criba.db')));
    const { snapshot } = await takeSnapshot(store, { root: tree.root, minDirBytes: MiB, minFileBytes: 100 * MiB, knownChildren: [] });
    const home = tree.dir('home');
    const run = (candidates: Candidate[], extra: Partial<DeleteSessionOptions> = {}) => {
      const io = memoryIo();
      const analysis: Analysis = {
        id: 1,
        snapshotId: snapshot.id,
        root: snapshot.root,
        createdAt: Date.now(),
        groups: [systemGroup],
        candidates,
        warnings: [],
        stats: { references: 0, filesRead: 0, skippedCloud: 0, repos: 0, durationMs: 0 },
      };
      const promise = runDeleteSession({
        store,
        snapshot,
        analysis,
        io,
        dataDir,
        plan: false,
        home,
        env: { USERPROFILE: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming'), OneDrive: '', OneDriveConsumer: '', OneDriveCommercial: '' },
        listProcesses: async () => [],
        agentActivity: async () => [],
        ...extra,
      });
      return { io, run: promise, text: () => io.stdout.join('\n') };
    };
    return { tree, store, snapshot, dataDir, home, old, run };
  }

  it('Temp registra los renombrados en la reserva y recupera restos si la sesión se corta antes del diario', async () => {
    const user = os.userInfo().username;
    const env = await makeEnv((tree, old) => {
      tree.file('temp\\viejo-a\\bloqueado.txt', 'a');
      tree.file('temp\\viejo-b\\ok.txt', 'b');
      tree.file('temp\\corte-a.criba-borrando\\x.txt', 'x');
      tree.file('temp\\corte-b.criba-borrando\\y.txt', 'y');
      tree.age('temp', old);
    });
    const { tree, store, snapshot, dataDir, home, run } = env;
    const tempDir = tree.path('temp');
    const blocked = tree.path('temp', 'viejo-a', 'bloqueado.txt');
    execFileSync('icacls', [blocked, '/deny', `${user}:(D)`], { stdio: 'ignore', windowsHide: true });

    const locks = new Locks(dataDir, 'sesion-temp');
    const acquired = locks.acquire(tempDir);
    assert.ok('lock' in acquired);
    try {
      const tempCandidate = candidate('c10000001', tempDir, {
        scope: 'old-entries',
        entries: [tree.path('temp', 'viejo-a'), tree.path('temp', 'viejo-b')],
        activityMatters: false,
      });
      const verification = await verifyCandidate(
        {
          store,
          snapshot,
          analysis: { id: 1, snapshotId: snapshot.id, root: snapshot.root, createdAt: Date.now(), groups: [systemGroup], candidates: [tempCandidate], warnings: [], stats: { references: 0, filesRead: 0, skippedCloud: 0, repos: 0, durationMs: 0 } },
          dataDir,
          env: { USERPROFILE: home, OneDrive: '', OneDriveConsumer: '', OneDriveCommercial: '' },
          home,
          now: Date.now,
          locks,
          protectedList: [],
          snapshotLinks: [],
          processes: async () => [],
          agentActivity: async () => [],
          recentMs: 7 * DAY,
        },
        tempCandidate,
      );
      const outcome = await executeVerified(verification, {
        locks,
        lock: acquired.lock,
        runCommand: async () => ({ code: 0, output: '' }),
        commandCwd: home,
      });
      assert.equal(outcome.result, 'parcial');
      assert.equal(fs.existsSync(tree.path('temp', 'viejo-b')), false, 'la entrada sana se borró');
      const leftoverA = tree.path('temp', 'viejo-a.criba-borrando');
      assert.equal(fs.existsSync(leftoverA), true);

      // En disco, la reserva conserva solo el resto pendiente con su ruta original exacta (viejo-b ya se quitó).
      const onDisk = locks.list().find((item) => item.file === acquired.lock.file);
      assert.ok(onDisk, 'la reserva sigue en disco');
      assert.deepEqual(lockRenamed(onDisk), [{ original: tree.path('temp', 'viejo-a'), renamed: leftoverA }]);
    } finally {
      locks.release(acquired.lock);
      const leftoverBlocked = tree.path('temp', 'viejo-a.criba-borrando', 'bloqueado.txt');
      if (fs.existsSync(leftoverBlocked)) {
        execFileSync('icacls', [leftoverBlocked, '/remove:d', user], { stdio: 'ignore', windowsHide: true });
      }
      fs.rmSync(tree.path('temp', 'viejo-a.criba-borrando'), { recursive: true, force: true });
    }

    // Simula un corte abrupto antes de escribir diario.jsonl: solo queda una reserva vieja con dos restos.
    const locksDir = path.join(dataDir, 'locks');
    fs.mkdirSync(locksDir, { recursive: true });
    const corteA = tree.path('temp', 'corte-a.criba-borrando');
    const corteB = tree.path('temp', 'corte-b.criba-borrando');
    fs.writeFileSync(
      path.join(locksDir, 'corte-temp.lock'),
      JSON.stringify({
        pid: 999_999,
        session: 'muerta',
        path: tempDir,
        createdAt: Date.now() - 60_000,
        renamedEntries: [
          { original: tree.path('temp', 'corte-a'), renamed: corteA },
          { original: tree.path('temp', 'corte-b'), renamed: corteB },
        ],
      }),
    );

    // Primera recuperación: termina corte-a y posterga corte-b → la reserva vieja sigue mientras quede corte-b.
    const first = run([], { prompt: scripted(['s', 'n']) });
    await first.run;
    assert.match(first.text(), /Era .*temp\\corte-a/);
    assert.match(first.text(), /Era .*temp\\corte-b/);
    assert.equal(fs.existsSync(corteA), false);
    assert.equal(fs.existsSync(corteB), true);
    assert.equal(fs.existsSync(path.join(locksDir, 'corte-temp.lock')), true, 'no quita la reserva mientras queden restos');

    // Segunda recuperación: termina corte-b → ahora sí limpia la reserva vieja.
    const second = run([], { prompt: scripted(['s']) });
    await second.run;
    assert.equal(fs.existsSync(corteB), false);
    assert.deepEqual(fs.readdirSync(locksDir), [], 'se limpia la reserva al terminar el último resto');

    // Compatibilidad con el formato previo de reserva única (`renamed`).
    assert.deepEqual(lockRenamed({ path: 'C:\\a', renamed: 'C:\\a.criba-borrando' }), [
      { original: 'C:\\a', renamed: 'C:\\a.criba-borrando' },
    ]);
  });

  it('OneDrive exige confirmación reforzada incluso en riesgo bajo', async () => {
    const { tree, dataDir, home, run } = await makeEnv((t, old) => {
      t.file('nube-uno\\cache\\a.bin', 2048);
      t.file('nube-dos\\cache\\b.bin', 2048);
      t.file('nube-tres\\cache\\c.bin', 2048);
      t.age('', old);
    });
    const env = {
      USERPROFILE: home,
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      OneDrive: tree.path('nube-uno'),
      OneDriveConsumer: tree.path('nube-dos'),
      OneDriveCommercial: tree.path('nube-tres'),
    };
    const items = [
      candidate('c10000010', tree.path('nube-uno', 'cache'), { risk: 'bajo' }),
      candidate('c10000011', tree.path('nube-dos', 'cache'), { risk: 'bajo' }),
      candidate('c10000012', tree.path('nube-tres', 'cache'), { risk: 'bajo' }),
    ];

    const plan = run(items, { plan: true, env });
    const planRes = await plan.run;
    assert.deepEqual(planRes.items.map((item) => item.confirmation), ['reforzada', 'reforzada', 'reforzada'], plan.text());
    assert.match(plan.text(), /Está en OneDrive: borrarlo también lo borra de la nube/);

    const wrong = run([items[0] as Candidate], { env, prompt: scripted(['s', 'otro-nombre']) });
    assert.equal((await wrong.run).items[0]?.result, 'salteado');
    assert.match(wrong.text(), /No coincide: no se borra/);
    assert.equal(fs.existsSync(tree.path('nube-uno', 'cache', 'a.bin')), true);

    const right = run([items[0] as Candidate], { env, prompt: scripted(['s', 'cache']) });
    assert.equal((await right.run).items[0]?.result, 'borrado', right.text());
    assert.equal(fs.existsSync(tree.path('nube-uno', 'cache')), false);
    assert.equal(readJournal(dataDir).at(-1)?.confirmation, 'reforzada');
  });

  it('si falla el listado de procesos bloquea carpetas normales y entradas de Temp', async () => {
    const { tree, run } = await makeEnv((t, old) => {
      t.file('carpeta\\a.bin', 2048);
      t.file('temp\\viejo\\b.tmp', 2048);
      t.age('', old);
    });
    const failing = async () => {
      throw new Error('WMI no disponible');
    };
    const folder = candidate('c10000020', tree.path('carpeta'));
    const temp = candidate('c10000021', tree.path('temp'), {
      scope: 'old-entries',
      entries: [tree.path('temp', 'viejo')],
      activityMatters: false,
    });
    const session = run([folder, temp], { listProcesses: failing, prompt: scripted(['s', 's']) });
    const result = await session.run;
    assert.deepEqual(result.items.map((item) => item.result), ['bloqueado', 'bloqueado'], session.text());
    assert.match(session.text(), /No se pudieron listar los procesos \(WMI no disponible\)/);
    assert.match(session.text(), /no se pudieron listar los procesos/);
    assert.equal(fs.existsSync(tree.path('carpeta', 'a.bin')), true);
    assert.equal(fs.existsSync(tree.path('temp', 'viejo', 'b.tmp')), true);
  });

  it('un candidato convertido en enlace se bloquea y removeLink respalda con rmdirSync', async () => {
    const { tree, run } = await makeEnv((t, old) => {
      t.file('destino\\valioso.txt', 'no tocar');
      t.junction('candidato-enlace', t.path('destino'));
      t.dir('carpeta-vacia');
      t.age('destino', old);
    });
    const session = run([candidate('c10000030', tree.path('candidato-enlace'))], { prompt: scripted(['s']) });
    const result = await session.run;
    assert.equal(result.items[0]?.result, 'bloqueado', session.text());
    assert.match(session.text(), /La ruta ahora es un enlace: Criba no borra enlaces sueltos/);
    assert.equal(fs.existsSync(tree.path('candidato-enlace')), true);
    assert.equal(fs.readFileSync(tree.path('destino', 'valioso.txt'), 'utf8'), 'no tocar');

    // En Windows, unlinkSync sobre una carpeta o symlink de carpeta falla con EPERM y cae a rmdirSync.
    removeLink(tree.path('carpeta-vacia'));
    assert.equal(fs.existsSync(tree.path('carpeta-vacia')), false);
  });

  it('symlinks de carpeta (mklink /D): quita internos sin tocar el destino y bloquea entrantes o sueltos', async (t) => {
    if (!TempTree.canCreateDirSymlink()) {
      if (process.env.CI) assert.fail('En CI (windows-latest) deben poder crearse symlinks de carpeta.');
      t.skip('Windows exige Modo desarrollador o administrador para crear symlinks de carpeta (en CI corre completo).');
      return;
    }
    const { tree, dataDir, run } = await makeEnv((tr, old) => {
      tr.file('destino-sym\\importante.txt', 'intacto');
      tr.file('con-symlinks\\basura.bin', 2048);
      tr.dirSymlink('con-symlinks\\link-abs', tr.path('destino-sym'));
      tr.dirSymlink('con-symlinks\\link-rel', '..\\destino-sym');
      tr.file('protegido-sym\\dep.js', 'x');
      tr.dirSymlink('afuera\\apunta', tr.path('protegido-sym'));
      tr.dirSymlink('candidato-sym', tr.path('destino-sym'));
      tr.age('destino-sym', old);
      tr.age('con-symlinks', old);
      tr.age('protegido-sym', old);
    });

    const del = run([candidate('c10000040', tree.path('con-symlinks'))], { prompt: scripted(['s']) });
    const delRes = await del.run;
    assert.equal(delRes.items[0]?.result, 'borrado', del.text());
    assert.equal(fs.existsSync(tree.path('con-symlinks')), false);
    assert.equal(fs.readFileSync(tree.path('destino-sym', 'importante.txt'), 'utf8'), 'intacto');
    const last = readJournal(dataDir).at(-1);
    assert.equal(last?.linksRemoved.length, 2, 'anota los dos symlinks de carpeta quitados');

    const blocked = run(
      [candidate('c10000041', tree.path('protegido-sym')), candidate('c10000042', tree.path('candidato-sym'))],
      { prompt: scripted(['s', 's']) },
    );
    const blockedRes = await blocked.run;
    assert.deepEqual(blockedRes.items.map((item) => item.result), ['bloqueado', 'bloqueado'], blocked.text());
    assert.match(blocked.text(), /Es destino de .*afuera\\apunta/);
    assert.match(blocked.text(), /La ruta ahora es un enlace/);
    assert.equal(fs.existsSync(tree.path('protegido-sym', 'dep.js')), true);
    assert.equal(fs.readFileSync(tree.path('destino-sym', 'importante.txt'), 'utf8'), 'intacto');
  });

  it('pseudo-TTY real (ConPTY): criba delete interactivo con s, Enter, confirmación reforzada y q', async () => {
    const tree = trackTree(TempTree.create('criba-del-pty-'));
    const old = new Date(Date.now() - 60 * DAY);
    tree.gitDate = old.toISOString();
    const makeRepo = (name: string, withLock: boolean, bytes: number): void => {
      const rel = `repos\\${name}`;
      tree.file(`${rel}\\package.json`, `{"name":"${name}"}\n`);
      if (withLock) tree.file(`${rel}\\package-lock.json`, '{}\n');
      tree.file(`${rel}\\.gitignore`, 'node_modules/\n');
      tree.file(`${rel}\\src\\index.js`, 'export default 1;\n');
      tree.git(rel, 'init', '-q');
      tree.git(rel, 'add', '-A');
      tree.git(rel, 'commit', '-q', '-m', 'inicial');
      tree.file(`${rel}\\node_modules\\dep\\bundle.bin`, bytes);
      tree.age(rel, old);
    };
    // Orden determinista: bajo riesgo primero (uno 7 MiB, dos 6 MiB), luego medio sin lockfile (tres 7 MiB, cuatro 6 MiB).
    makeRepo('uno', true, 7 * MiB);
    makeRepo('dos', true, 6 * MiB);
    makeRepo('tres', false, 7 * MiB);
    makeRepo('cuatro', false, 6 * MiB);

    const dataDir = tree.path('datos');
    const dbFile = path.join(dataDir, 'criba.db');
    const store = Store.open(dbFile);
    try {
      await takeSnapshot(store, { root: tree.root, minDirBytes: MiB, minFileBytes: 100 * MiB, knownChildren: [] });
    } finally {
      store.close();
    }

    const fakeHome = tree.dir('home');
    const cliEntry = path.resolve(import.meta.dirname, '..', 'bin', 'criba.js');
    const pty = await runInPseudoTty({
      file: process.execPath,
      args: [cliEntry, 'delete', '--db', dbFile],
      cwd: path.resolve(import.meta.dirname, '..'),
      env: {
        ...process.env,
        CRIBA_HOME: dataDir,
        USERPROFILE: fakeHome,
        LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
        APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
        OneDrive: '',
        OneDriveConsumer: '',
        OneDriveCommercial: '',
      },
      steps: [
        { waitFor: '¿Borrar? [s/N/q]', send: 's\r' },
        { waitFor: '¿Borrar? [s/N/q]', send: '\r' },
        { waitFor: '¿Borrar? [s/N/q]', send: 's\r' },
        { waitFor: 'escribí el nombre', send: 'node_modules\r' },
        { waitFor: '¿Borrar? [s/N/q]', send: 'q\r' },
      ],
      timeoutMs: 45_000,
    });

    assert.equal(pty.code, 0, pty.output);
    assert.equal(pty.matchedSteps, 5, pty.output);
    assert.doesNotMatch(pty.output, /solo corre en una terminal interactiva/);
    assert.match(pty.output, /Resumen: 2 borrados, 2 salteados \(terminaste antes\)/);

    assert.equal(fs.existsSync(tree.path('repos', 'uno', 'node_modules')), false);
    assert.equal(fs.existsSync(tree.path('repos', 'dos', 'node_modules')), true);
    assert.equal(fs.existsSync(tree.path('repos', 'tres', 'node_modules')), false);
    assert.equal(fs.existsSync(tree.path('repos', 'cuatro', 'node_modules')), true);

    const journal = readJournal(dataDir);
    assert.deepEqual(
      journal.map((entry) => ({ result: entry.result, confirmation: entry.confirmation })),
      [
        { result: 'borrado', confirmation: 'simple' },
        { result: 'salteado', confirmation: null },
        { result: 'borrado', confirmation: 'reforzada' },
      ],
    );
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'locks')), [], 'sin reservas colgadas tras salir con q');
  });
});
