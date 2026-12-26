// Demo con --delete: creación fuera de AppData, comandos oficiales aislados, modo --plan y
// borrado interactivo sobre el disco sintético sin tocar nada afuera ni los ítems protegidos.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createDeleteTree, demoCommandRunner, runDemo } from '../scripts/demo.ts';
import { memoryIo } from '../src/cli/io.ts';
import { journalFile, readJournal } from '../src/delete/journal.ts';
import type { Prompt } from '../src/delete/session.ts';
import { TempTree } from './helpers/tree.ts';

function scripted(answers: string[]): Prompt {
  const queue = [...answers];
  return async () => (queue.length > 0 ? (queue.shift() as string) : null);
}

describe('demo con --delete', () => {
  const trees: TempTree[] = [];
  const track = (tree: TempTree): TempTree => {
    trees.push(tree);
    return tree;
  };

  after(() => {
    for (const tree of trees) tree.cleanup();
  });

  it('elige <base>\\demo si está libre y usa criba-demo-* si ya existe sin tocar la existente', () => {
    const base = track(TempTree.create('criba-demo-drive-'));
    const first = createDeleteTree(base.root);
    track(first.tree);
    assert.equal(first.fellBackToTemp, false);
    assert.equal(first.tree.root, path.join(base.root, 'demo'));

    const marker = first.tree.file('propio.txt', 'no borrar');
    const second = createDeleteTree(base.root);
    track(second.tree);
    assert.equal(second.fellBackToTemp, false);
    assert.notEqual(second.tree.root, first.tree.root);
    assert.match(path.basename(second.tree.root), /^criba-demo-/);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'no borrar');
  });

  it('el ejecutor de comandos de la demo solo limpia la caché sintética dentro del árbol', async () => {
    const tree = track(TempTree.create('criba-demo-cmd-'));
    const home = tree.dir('Users\\ana');
    const cacheFile = tree.file('Users\\ana\\AppData\\Local\\npm-cache\\_cacache\\a.bin', 'x');
    const runner = demoCommandRunner(tree.root, home);

    const ok = await runner('npm cache clean --force', 'cmd', tree.root);
    assert.equal(ok.code, 0);
    assert.equal(fs.existsSync(cacheFile), false);
    assert.equal(fs.existsSync(path.join(home, 'AppData', 'Local', 'npm-cache')), true);

    const denied = await runner('Clear-RecycleBin -DriveLetter C -Force', 'powershell', tree.root);
    assert.equal(denied.code, 1);
    assert.match(denied.output, /no se ejecutan comandos externos/i);

    const outside = track(TempTree.create('criba-demo-out-'));
    const outsideFile = outside.file('AppData\\Local\\npm-cache\\keep.bin', 'intacto');
    const escaped = await demoCommandRunner(tree.root, outside.root)('npm cache clean --force', 'cmd', tree.root);
    assert.equal(escaped.code, 1);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'intacto');
  });

  it('valida opciones y exige terminal interactiva sin --plan', async () => {
    const io1 = memoryIo();
    assert.equal((await runDemo({ plan: true, io: io1 })).code, 2);
    assert.match(io1.stderr.join('\n'), /junto con --delete/);

    const base = track(TempTree.create('criba-demo-overlap-'));
    const io2 = memoryIo();
    const root = base.path('disco');
    assert.equal((await runDemo({ delete: true, plan: true, root, out: path.join(root, 'out'), io: io2 })).code, 2);
    assert.match(io2.stderr.join('\n'), /no puede superponerse/);
    assert.equal(fs.existsSync(root), false);

    if (process.stdin.isTTY !== true) {
      const io3 = memoryIo();
      assert.equal((await runDemo({ delete: true, io: io3 })).code, 2);
      assert.match(io3.stderr.join('\n'), /terminal interactiva/);
    }
  });

  it('--delete --plan comprueba los 8 candidatos sin borrar, excluye los protegidos y limpia la carpeta', async () => {
    const base = track(TempTree.create('criba-demo-plan-'));
    const root = base.path('demo');
    const out = base.path('out');
    const io = memoryIo();
    const result = await runDemo({
      delete: true,
      plan: true,
      root,
      out,
      io,
      listProcesses: async () => [],
    });
    const output = io.stdout.join('\n');
    assert.equal(result.code, 0, io.stderr.join('\n'));
    assert.equal(result.deleteResult?.items.length, 8, output);
    assert.ok(result.deleteResult?.items.every((item) => item.result === 'se puede borrar'), output);
    const offered = result.deleteResult?.items.map((item) => item.path) ?? [];
    for (const forbidden of ['build-viejo', 'artifacts', 'tienda-web\\node_modules', 'tienda-web-pagos', 'api-pedidos']) {
      assert.ok(!offered.some((entry) => entry.includes(forbidden)), `no debía ofrecerse ${forbidden}`);
    }
    assert.equal(fs.existsSync(journalFile(result.deleteDataDir ?? '')), false, '--plan no escribe diario');
    assert.equal(fs.existsSync(root), false, 'sin --keep borra la carpeta de la demo al terminar');
    assert.match(output, /Protegidos \(se conservan y nunca se ofrecen\):/);
    assert.match(output, /npm run demo -- --delete/);
  });

  it('--delete borra los ítems aprobados, exige nombre en riesgo medio y deja intactos los protegidos y temporales recientes', async () => {
    const base = track(TempTree.create('criba-demo-run-'));
    const root = base.path('demo');
    const out = base.path('out');
    const io = memoryIo();
    // Orden de candidatos: 1 landing\node_modules (s), 2 npm-cache (s), 3 app-movil\app\build (Enter),
    // 4 Temp (s), 5 tienda-web\dist (Enter), 6 .gradle\caches (Enter),
    // 7 portfolio-viejo\node_modules (s + nombre), 8 Downloads\node-v20-x64.msi (q).
    const result = await runDemo({
      delete: true,
      keep: true,
      root,
      out,
      io,
      prompt: scripted(['s', 's', '', 's', '', '', 's', 'node_modules', 'q']),
      listProcesses: async () => [],
      freeSpace: async () => 20 * 1024 ** 3,
    });
    const output = io.stdout.join('\n');
    assert.equal(result.code, 0, io.stderr.join('\n'));
    assert.deepEqual(
      result.deleteResult?.items.map((item) => item.result),
      ['borrado', 'borrado', 'salteado', 'borrado', 'salteado', 'salteado', 'borrado', 'salteado'],
      output,
    );
    assert.equal(result.deleteResult?.quit, true);

    // Borrados dentro del disco sintético.
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'repos', 'landing', 'node_modules')), false);
    assert.deepEqual(fs.readdirSync(path.join(root, 'Users', 'ana', 'AppData', 'Local', 'npm-cache')), []);
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'AppData', 'Local', 'Temp', 'vite-build-1234')), false);
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'repos', 'portfolio-viejo', 'node_modules')), false);

    // Salteados y temporal reciente siguen intactos.
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'AppData', 'Local', 'Temp', 'en-uso.tmp')), true);
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'repos', 'app-movil', 'app', 'build')), true);
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'repos', 'tienda-web', 'dist')), true);
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'Downloads', 'node-v20-x64.msi')), true);

    // Las 5 protecciones de la demo siguen intactas.
    assert.equal(fs.existsSync(path.join(root, 'build-viejo', 'jdk-21', 'release')), true);
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'repos', 'app-movil', 'artifacts', 'releases', 'app-1.4.0-release.apk')), true);
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'repos', 'tienda-web', 'node_modules', 'vite', 'dist', 'node.js')), true);
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'repos', 'tienda-web-pagos', 'src', 'borrador.js')), true);
    assert.equal(fs.existsSync(path.join(root, 'Users', 'ana', 'repos', 'api-pedidos', 'node_modules', 'express', 'index.js')), true);

    // El diario quedó aislado en --out.
    const journal = readJournal(result.deleteDataDir ?? '');
    assert.equal(journal.filter((entry) => entry.result === 'borrado').length, 4);
  });

  it('--delete --group repos acota la sesión a los 4 candidatos de repositorios', async () => {
    const base = track(TempTree.create('criba-demo-group-'));
    const io = memoryIo();
    const result = await runDemo({
      delete: true,
      plan: true,
      group: 'repos',
      root: base.path('demo'),
      out: base.path('out'),
      io,
      listProcesses: async () => [],
    });
    assert.equal(result.code, 0, io.stderr.join('\n'));
    assert.equal(result.deleteResult?.items.length, 4);
    assert.deepEqual(
      result.deleteResult?.items.map((item) => item.confirmation),
      ['simple', 'simple', 'simple', 'reforzada'],
    );
  });
});
