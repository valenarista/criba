import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { memoryIo } from '../src/cli/io.ts';
import { compareSnapshots } from '../src/diff/diff.ts';
import { takeSnapshot } from '../src/scan/snapshot.ts';
import { Store } from '../src/store/db.ts';
import { pathKey } from '../src/util/paths.ts';
import { TempTree } from './helpers/tree.ts';

const MiB = 1024 ** 2;

describe('fotos y comparación', () => {
  let tree: TempTree;
  let store: Store;
  let dbFile: string;
  let root: string;

  before(() => {
    tree = TempTree.create();
    dbFile = tree.path('datos', 'criba.db');
    store = Store.open(dbFile);
    root = tree.dir('disco');
    tree.file('disco\\usuarios\\ana\\documentos\\informe.pdf', 2 * MiB);
    tree.file('disco\\usuarios\\ana\\cache\\viejo.bin', 3 * MiB);
    tree.file('disco\\programas\\app\\app.exe', 4 * MiB);
    tree.junction('disco\\atajo', tree.path('disco', 'programas'));
  });

  after(() => {
    store.close();
    tree.cleanup();
  });

  it('guarda la foto y la reconstruye desde la base', async () => {
    const { snapshot } = await takeSnapshot(store, { root, minDirBytes: MiB, minFileBytes: 2 * MiB, workers: 2 });
    assert.equal(snapshot.status, 'complete');
    assert.equal(snapshot.files, 3);
    assert.equal(snapshot.disk, 9 * MiB);
    assert.equal(snapshot.links, 1);
    assert.equal(snapshot.system?.isVolumeRoot, false);
    assert.ok(snapshot.volumeTotal && snapshot.volumeTotal > 0);

    const rows = store.dirStats(snapshot.id);
    const paths = new Set(rows.map((row) => pathKey(row.path)));
    assert.ok(paths.has(pathKey(tree.path('disco', 'usuarios', 'ana', 'cache'))));
    assert.equal(store.dirStat(snapshot.id, tree.path('disco', 'usuarios'))?.disk, 5 * MiB);
    assert.equal(store.links(snapshot.id)[0]?.path.toLowerCase(), tree.path('disco', 'atajo').toLowerCase());
    assert.equal(store.largeFiles(snapshot.id).length, 3);
    const children = store.childDirs(snapshot.id, snapshot.rootPathId);
    assert.deepEqual(
      children.map((row) => row.path.split('\\').pop()),
      ['usuarios', 'programas'],
      'ordenadas por tamaño en disco',
    );
  });

  it('explica el crecimiento en la carpeta más profunda', async () => {
    tree.file('disco\\usuarios\\ana\\cache\\nuevo\\lote\\a.bin', 6 * MiB);
    tree.file('disco\\usuarios\\ana\\cache\\nuevo\\lote\\b.bin', 2 * MiB);
    fs.rmSync(tree.path('disco', 'programas', 'app'), { recursive: true });
    const { snapshot: second } = await takeSnapshot(store, { root, minDirBytes: MiB, minFileBytes: 2 * MiB });
    const first = store.previousComplete(second);
    assert.ok(first);
    const diff = compareSnapshots(store, first, second, MiB);
    assert.equal(diff.totalDelta, 4 * MiB);

    const growth = diff.explained.filter((change) => change.own > 0);
    assert.equal(growth.length, 1, JSON.stringify(diff.explained.map((c) => [c.path, c.own])));
    assert.equal(pathKey(growth[0]?.path ?? ''), pathKey(tree.path('disco', 'usuarios', 'ana', 'cache', 'nuevo', 'lote')));
    assert.equal(growth[0]?.own, 8 * MiB);
    assert.equal(growth[0]?.status, 'nueva');

    const shrink = diff.explained.filter((change) => change.own < 0);
    assert.equal(shrink.length, 1);
    assert.equal(pathKey(shrink[0]?.path ?? ''), pathKey(tree.path('disco', 'programas', 'app')));
    assert.equal(shrink[0]?.status, 'desapareció');

    const files = new Map(diff.largeFiles.map((file) => [file.path.split('\\').pop(), file.status]));
    assert.equal(files.get('a.bin'), 'nueva');
    assert.equal(files.get('app.exe'), 'desapareció');
  });

  it('la CLI escanea, lista, compara y muestra errores', async () => {
    tree.file('disco\\usuarios\\ana\\descargas\\instalador.exe', 5 * MiB);
    const io = memoryIo();
    const code = await main(['scan', root, '--db', dbFile, '--min-dir', '1MiB', '--min-file', '4MiB'], io);
    assert.equal(code, 0, io.stderr.join('\n'));
    const output = io.stdout.join('\n');
    assert.match(output, /Foto #3 de .*completa/);
    assert.match(output, /Carpetas más grandes/);
    assert.match(output, /instalador\.exe/);
    assert.match(output, /Cambios de la foto #2/);

    const list = memoryIo();
    assert.equal(await main(['snapshots', '--db', dbFile], list), 0);
    assert.equal(list.stdout.join('\n').match(/completa/g)?.length, 3);

    const diff = memoryIo();
    assert.equal(await main(['diff', '--db', dbFile, '--from', '1', '--to', '3', '--min', '1MiB'], diff), 0);
    assert.match(diff.stdout.join('\n'), /descargas/);

    const top = memoryIo();
    assert.equal(await main(['top', tree.path('disco', 'usuarios'), '--db', dbFile], top), 0);
    assert.match(top.stdout.join('\n'), /ana/);

    const errors = memoryIo();
    assert.equal(await main(['errors', '--db', dbFile], errors), 0);
    assert.match(errors.stdout.join('\n'), /No hubo rutas sin acceso/);

    const bad = memoryIo();
    assert.equal(await main(['diff', '--db', dbFile, '--from', '99'], bad), 2);
    assert.match(bad.stderr.join('\n'), /No existe la foto #99/);
    assert.equal(await main(['scan', '--nada'], memoryIo()), 2);
  });
});
