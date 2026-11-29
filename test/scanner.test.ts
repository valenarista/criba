import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { scanTree } from '../src/scan/scanner.ts';
import { DirFlag } from '../src/scan/types.ts';
import { normalizePath, pathKey } from '../src/util/paths.ts';
import { collectSink, TempTree } from './helpers/tree.ts';

const KiB = 1024;
const MiB = 1024 ** 2;

describe('escáner', () => {
  let tree: TempTree;
  let outside: TempTree;
  let scanRoot: string;
  let longFile: string;
  const old = new Date(2024, 0, 15, 10, 0);
  const recent = new Date(2026, 10, 20, 18, 30);

  before(() => {
    tree = TempTree.create();
    outside = TempTree.create('criba-outside-');
    outside.file('ajeno\\pesado.bin', 3 * MiB);
    scanRoot = tree.dir('raiz');
    tree.file('raiz\\a\\uno.bin', 300 * KiB, old);
    tree.file('raiz\\a\\chico.txt', 'hola', recent);
    tree.file('raiz\\b\\grande.bin', 2 * MiB, old);
    tree.hardlink('raiz\\b\\grande.bin', 'raiz\\c\\otro-nombre.bin');
    tree.junction('raiz\\enlace-afuera', outside.path('ajeno'));
    tree.junction('raiz\\a\\enlace-hermano', tree.path('raiz', 'b'));
    const long = tree.longDir('raiz\\largo', 320);
    longFile = `${long}\\final.txt`;
    fs.writeFileSync(longFile, 'x'.repeat(5000));
    tree.file('raiz\\proyecto\\.git\\HEAD', 'ref: refs/heads/main\n');
    tree.file('raiz\\proyecto\\package.json', '{}');
    tree.file('raiz\\proyecto\\node_modules\\dep\\index.js', 2 * KiB);
    tree.file('raiz\\worktree\\.git', `gitdir: ${tree.path('raiz', 'proyecto', '.git', 'worktrees', 'wt')}\n`);
    tree.denyList('raiz\\prohibida');
  });

  after(() => {
    tree.cleanup();
    outside.cleanup();
  });

  const run = async (minDirBytes = 1, minFileBytes = MiB) => {
    const { sink, result } = collectSink();
    const totals = await scanTree({ root: scanRoot, minDirBytes, minFileBytes, workers: 4 }, sink);
    const byPath = new Map(result.dirs.map((dir) => [pathKey(dir.path), dir]));
    const dir = (relative: string) => byPath.get(pathKey(`${scanRoot}\\${relative}`.replace(/\\$/, '')));
    return { totals, result, dir, rootRecord: byPath.get(pathKey(scanRoot)) };
  };

  it('suma tamaños y cuenta archivos sin seguir junctions', async () => {
    const { totals, rootRecord } = await run();
    // uno.bin + chico.txt + grande.bin (y su enlace duro) + final.txt + HEAD + package.json + index.js + .git
    assert.equal(totals.files, 9);
    const expectedLogical = 300 * KiB + 4 + 2 * MiB * 2 + 5000 + 21 + 2 + 2 * KiB + fs.statSync(tree.path('raiz', 'worktree', '.git')).size;
    assert.equal(totals.logical, expectedLogical);
    assert.equal(rootRecord?.logical, expectedLogical);
    assert.equal(rootRecord?.files, 9);
    // Nada de lo que está detrás de «enlace-afuera» (3 MiB) entra en la cuenta.
    assert.ok(totals.disk < 3 * MiB);
  });

  it('registra los enlaces con su destino', async () => {
    const { result, totals } = await run();
    assert.equal(totals.links, 2);
    const targets = new Map(result.links.map((link) => [pathKey(link.path), link.target && normalizePath(link.target)]));
    assert.equal(targets.get(pathKey(tree.path('raiz', 'enlace-afuera'))), normalizePath(outside.path('ajeno')));
    assert.equal(targets.get(pathKey(tree.path('raiz', 'a', 'enlace-hermano'))), normalizePath(tree.path('raiz', 'b')));
  });

  it('cuenta los enlaces duros una sola vez y los saca de «liberable»', async () => {
    const { totals, dir } = await run();
    const b = dir('b');
    const c = dir('c');
    assert.ok(b && c);
    assert.equal(b.disk + c.disk, 2 * MiB, 'el bloque de 2 MiB aparece una sola vez');
    assert.equal(b.freeable, 0);
    assert.equal(c.freeable, 0);
    assert.equal(b.hardlinked, 2 * MiB);
    assert.equal(totals.hardlinked, 2 * MiB);
  });

  it('usa el tamaño real en disco', async () => {
    const { dir } = await run();
    const a = dir('a');
    assert.ok(a);
    // 300 KiB ocupan 300 KiB (múltiplo de 4 KiB) y los 4 bytes de chico.txt viven en la MFT.
    assert.ok(a.disk >= 300 * KiB && a.disk <= 304 * KiB, `en disco: ${a.disk}`);
    assert.equal(a.freeable, a.disk);
  });

  it('lee rutas largas y guarda su longitud', async () => {
    const { dir, rootRecord, totals } = await run();
    assert.ok(longFile.length > 320);
    assert.equal(dir('largo')?.files, 1);
    assert.equal(rootRecord?.maxPathLength, longFile.length);
    assert.equal(totals.errors, 1, 'solo la carpeta prohibida');
  });

  it('guarda la fecha del archivo más reciente', async () => {
    const { dir } = await run();
    assert.equal(dir('a')?.newestMtime, recent.getTime());
    assert.equal(dir('b')?.newestMtime, old.getTime());
  });

  it('detecta repositorios, worktrees y marcadores', async () => {
    const { result, dir } = await run();
    const markers = new Map(result.gitMarkers.map((marker) => [pathKey(marker.path), marker]));
    assert.equal(markers.get(pathKey(tree.path('raiz', 'proyecto')))?.kind, 'dir');
    const worktree = markers.get(pathKey(tree.path('raiz', 'worktree')));
    assert.equal(worktree?.kind, 'file');
    assert.equal(worktree?.gitdir, normalizePath(tree.path('raiz', 'proyecto', '.git', 'worktrees', 'wt')));
    const project = dir('proyecto');
    assert.ok(project && project.flags & DirFlag.GIT_DIR && project.flags & DirFlag.PACKAGE_JSON);
    assert.ok((dir('proyecto\\node_modules')?.flags ?? 0) & DirFlag.NODE_MODULES);
    assert.ok((dir('worktree')?.flags ?? 0) & DirFlag.GIT_FILE);
  });

  it('registra las carpetas sin acceso y sigue', async () => {
    const { result, dir } = await run();
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]?.op, 'opendir');
    assert.equal(result.errors[0]?.code, 'EPERM');
    assert.ok((dir('prohibida')?.flags ?? 0) & DirFlag.INCOMPLETE);
  });

  it('guarda solo carpetas sobre el umbral, pero los totales no cambian', async () => {
    const full = await run(1);
    const filtered = await run(MiB);
    assert.equal(filtered.rootRecord?.logical, full.rootRecord?.logical);
    assert.equal(filtered.rootRecord?.disk, full.rootRecord?.disk);
    assert.ok(filtered.dir('a'), 'a está a profundidad 1: siempre se guarda');
    assert.equal(filtered.dir('largo\\segmento_largo_000'), undefined, 'carpeta chica y profunda: no se guarda');
    assert.ok(filtered.dir('proyecto'), 'los repos se guardan aunque sean chicos');
    assert.ok(filtered.result.dirs.length < full.result.dirs.length);
  });

  it('registra los archivos grandes', async () => {
    const { result } = await run(1, MiB);
    const names = result.largeFiles.map((file) => file.path.split('\\').pop()).sort();
    assert.deepEqual(names, ['grande.bin', 'otro-nombre.bin']);
    assert.ok(result.largeFiles.every((file) => file.nlink === 2));
  });

  it('respeta las exclusiones', async () => {
    const { sink } = collectSink();
    const totals = await scanTree({ root: scanRoot, minDirBytes: 1, minFileBytes: MiB, exclude: ['node_modules', '*.bin'] }, sink);
    assert.equal(totals.files, 5);
  });

  it('se puede interrumpir', async () => {
    const controller = new AbortController();
    controller.abort();
    const { sink } = collectSink();
    const totals = await scanTree({ root: scanRoot, minDirBytes: 1, minFileBytes: MiB, signal: controller.signal }, sink);
    assert.equal(totals.aborted, true);
  });

  it('no acepta un enlace como raíz', async () => {
    const { sink } = collectSink();
    await assert.rejects(
      scanTree({ root: tree.path('raiz', 'enlace-afuera'), minDirBytes: 1, minFileBytes: MiB }, sink),
      /es un enlace/,
    );
  });
});
