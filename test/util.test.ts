import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countOf, formatBytes, formatDate, formatDelta, formatDuration, parseSize } from '../src/util/format.ts';
import { truncateMiddle } from '../src/cli/table.ts';
import {
  childPath,
  isDriveRoot,
  isSameOrInside,
  joinComponents,
  normalizePath,
  pathKey,
  splitComponents,
} from '../src/util/paths.ts';
import { parseDirListing } from '../src/scan/volume.ts';

describe('formatos', () => {
  it('muestra bytes con unidades binarias y coma decimal', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1023), '1.023 B');
    assert.equal(formatBytes(1536), '1,5 KiB');
    assert.equal(formatBytes(3 * 1024 ** 3), '3,0 GiB');
    assert.equal(formatBytes(-2 * 1024 ** 2), '-2,0 MiB');
    assert.equal(formatDelta(1024), '+1,0 KiB');
    assert.equal(formatDelta(0), '0 B');
  });

  it('interpreta tamaños', () => {
    assert.equal(parseSize('1MiB'), 1024 ** 2);
    assert.equal(parseSize('100MB'), 100 * 1024 ** 2);
    assert.equal(parseSize('2G'), 2 * 1024 ** 3);
    assert.equal(parseSize('1,5k'), 1536);
    assert.equal(parseSize('512'), 512);
    assert.throws(() => parseSize('mucho'), /Tamaño inválido/);
  });

  it('formatea fechas y duraciones', () => {
    assert.equal(formatDate(new Date(2026, 10, 29, 9, 5).getTime()), '29/11/2026 09:05');
    assert.equal(formatDate(null), '—');
    assert.equal(formatDuration(42_000), '42 s');
    assert.equal(formatDuration(192_000), '3 min 12 s');
    assert.equal(formatDuration(3_900_000), '1 h 5 min');
  });

  it('concuerda el plural con la cantidad', () => {
    assert.equal(countOf(1, 'archivo', 'archivos'), '1 archivo');
    assert.equal(countOf(0, 'archivo', 'archivos'), '0 archivos');
    assert.equal(countOf(1234, 'ítem', 'ítems'), '1.234 ítems');
  });

  it('recorta por el medio', () => {
    assert.equal(truncateMiddle('abcdefghij', 5), 'ab…ij');
    assert.equal(truncateMiddle('corto', 10), 'corto');
  });
});

describe('rutas', () => {
  it('normaliza rutas de Windows', () => {
    assert.equal(normalizePath('c:\\Users\\Ana\\'), 'C:\\Users\\Ana');
    assert.equal(normalizePath('C:/Users/Ana/x/../y'), 'C:\\Users\\Ana\\y');
    assert.equal(normalizePath('\\\\?\\C:\\largo'), 'C:\\largo');
    assert.equal(normalizePath('C:\\'), 'C:\\');
  });

  it('compara sin distinguir mayúsculas', () => {
    assert.equal(pathKey('C:\\Users\\ANA'), 'c:\\users\\ana');
    assert.ok(isSameOrInside('C:\\Users\\ana\\x', 'c:\\users\\Ana'));
    assert.ok(isSameOrInside('C:\\Users\\ana', 'C:\\Users\\ana'));
    assert.ok(!isSameOrInside('C:\\Users\\anabel', 'C:\\Users\\ana'));
    assert.ok(isSameOrInside('C:\\Users', 'C:\\'));
  });

  it('separa y une componentes', () => {
    assert.deepEqual(splitComponents('C:\\Users\\ana'), ['C:', 'Users', 'ana']);
    assert.deepEqual(splitComponents('C:\\'), ['C:']);
    assert.equal(joinComponents(['C:']), 'C:\\');
    assert.equal(joinComponents(['C:', 'Users']), 'C:\\Users');
    assert.equal(childPath('C:\\', 'Users'), 'C:\\Users');
    assert.equal(childPath('C:\\Users', 'ana'), 'C:\\Users\\ana');
    assert.ok(isDriveRoot('C:\\'));
    assert.ok(!isDriveRoot('C:\\Users'));
  });
});

describe('archivos de sistema', () => {
  it('lee tamaños de «dir /a /-c» en español y en inglés', () => {
    const spanish = [
      ' Directorio de C:\\',
      '24/11/2026  23:08        3172909056 hiberfil.sys',
      '29/11/2026  18:38       13604864000 pagefile.sys',
      '24/11/2026  23:08          16777216 swapfile.sys',
      '17/07/2026  14:55             12288 DumpStack.log',
    ].join('\r\n');
    assert.deepEqual(parseDirListing(spanish, 'C:\\'), [
      { name: 'hiberfil.sys', path: 'C:\\hiberfil.sys', size: 3172909056 },
      { name: 'pagefile.sys', path: 'C:\\pagefile.sys', size: 13604864000 },
      { name: 'swapfile.sys', path: 'C:\\swapfile.sys', size: 16777216 },
    ]);
    const english = '11/24/2026  11:08 PM     3172909056 hiberfil.sys';
    assert.equal(parseDirListing(english, 'C:\\')[0]?.size, 3172909056);
  });
});
