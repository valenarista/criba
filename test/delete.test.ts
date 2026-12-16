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
import { readJournal } from '../src/delete/journal.ts';
import { Locks } from '../src/delete/locks.ts';
import { mentionsPath, processesUsing } from '../src/delete/processes.ts';
import { runDeleteSession, selectCandidates, type DeleteSessionOptions, type Prompt } from '../src/delete/session.ts';
import { takeSnapshot } from '../src/scan/snapshot.ts';
import { Store, type SnapshotRow } from '../src/store/db.ts';
import { pathKey } from '../src/util/paths.ts';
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
