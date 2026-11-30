import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, describe, it } from 'node:test';
import { resolveGitFile } from '../src/repos/git.ts';
import { cleanReference, extractPaths } from '../src/repos/references.ts';
import { encodeClaudeProject } from '../src/repos/sessions.ts';
import { loadGeneralRules } from '../src/rules/load.ts';
import { matchesPattern, patternRelation, resolvePattern, staticPrefix } from '../src/rules/patterns.ts';
import { parseProjectRules } from '../src/rules/schema.ts';
import { scanTree } from '../src/scan/scanner.ts';
import { groupByParent } from '../src/scan/snapshot.ts';
import { expandEnv, parseRegQuery, pathsInValue } from '../src/system/env.ts';
import { collectSink, TempTree } from './helpers/tree.ts';

describe('referencias en texto', () => {
  it('encuentra rutas absolutas en scripts, JSON y Markdown', () => {
    assert.deepEqual(extractPaths('$jdk = "C:\\herramientas-viejas\\jdk-21\\bin"'), ['C:\\herramientas-viejas\\jdk-21\\bin']);
    assert.deepEqual(extractPaths('{ "buildDir": "C:\\\\salida-build\\\\out" },'), ['C:\\salida-build\\out']);
    assert.deepEqual(extractPaths('copiar a C:/builds/app/release.'), ['C:\\builds\\app\\release']);
    assert.deepEqual(extractPaths('dir "C:\\Program Files\\Android\\Android Studio"'), ['C:\\Program Files\\Android\\Android Studio']);
    assert.deepEqual(extractPaths('ver `D:\\datos\\fotos`'), ['D:\\datos\\fotos']);
    assert.deepEqual(extractPaths('sin rutas: http://ejemplo.com/a:b'), []);
  });

  it('expande variables y corta los globs', () => {
    const local = process.env.LOCALAPPDATA as string;
    assert.equal(cleanReference('%LOCALAPPDATA%\\Android\\Sdk'), `${local}\\Android\\Sdk`);
    assert.equal(cleanReference('C:/out/**/*.apk'), 'C:\\out');
    assert.equal(cleanReference('%NO_EXISTE_CRIBA%\\x'), null);
    assert.equal(cleanReference('C:\\'), null, 'la raíz sola no es una referencia útil');
  });

  it('separa rutas de variables tipo PATH', () => {
    assert.deepEqual(pathsInValue('C:\\a;"C:\\b c";relativo;;D:/d'), ['C:\\a', 'C:\\b c', 'D:/d']);
  });

  it('lee la salida de reg query', () => {
    const output = [
      'HKEY_CURRENT_USER\\Environment',
      '    JAVA_HOME    REG_SZ    C:\\herramientas-viejas\\jdk-21',
      '    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin;C:\\tools',
      '    NUMERO    REG_DWORD    0x1',
    ].join('\r\n');
    assert.deepEqual(parseRegQuery(output), [
      { name: 'JAVA_HOME', value: 'C:\\herramientas-viejas\\jdk-21' },
      { name: 'Path', value: '%USERPROFILE%\\bin;C:\\tools' },
    ]);
  });

  it('expande variables de Windows y de PowerShell', () => {
    const env = { USERPROFILE: 'C:\\Users\\ana', TOOLS: 'D:\\tools' };
    assert.equal(expandEnv('%userprofile%\\.gradle', env), 'C:\\Users\\ana\\.gradle');
    assert.equal(expandEnv('$env:TOOLS\\jdk', env), 'D:\\tools\\jdk');
    assert.equal(expandEnv('${env:TOOLS}\\jdk', env), 'D:\\tools\\jdk');
    assert.equal(expandEnv('%FALTA%\\x', env), null);
  });
});

describe('patrones de reglas', () => {
  it('resuelve rutas relativas a la raíz del repo', () => {
    assert.equal(resolvePattern('artifacts/**', 'C:\\repos\\app'), 'C:\\repos\\app\\artifacts\\**');
    assert.equal(resolvePattern('./build', 'C:\\repos\\app'), 'C:\\repos\\app\\build');
    assert.equal(resolvePattern('C:/salida-build', 'C:\\repos\\app'), 'C:\\salida-build');
    assert.equal(staticPrefix('C:\\repos\\app\\artifacts\\**\\*.apk'), 'C:\\repos\\app\\artifacts');
  });

  it('distingue «está dentro» de «contiene»', () => {
    const evidence = 'C:\\repos\\app\\artifacts\\**';
    assert.equal(patternRelation('C:\\repos\\app\\artifacts\\logs', evidence), 'inside');
    assert.equal(patternRelation('C:\\repos\\app\\artifacts', evidence), 'inside');
    assert.equal(patternRelation('C:\\repos\\app', evidence), 'contains');
    assert.equal(patternRelation('C:\\repos\\app\\node_modules', evidence), null);
    assert.equal(patternRelation('C:\\repos\\app\\x', 'C:\\repos\\app\\x'), 'inside');
    assert.ok(matchesPattern('C:\\Repos\\App\\out\\a.APK', 'C:\\repos\\app\\out\\*.apk'));
  });
});

describe('.criba.yml', () => {
  it('acepta un archivo válido', () => {
    const rules = parseProjectRules(
      {
        version: 1,
        evidence: ['artifacts/**'],
        shared_tools: 'C:/tools/jdk-21',
        external_paths: ['C:/build', { path: 'C:/otra', what: 'Salida de Gradle' }],
        discard: [{ path: 'C:/build', when: { copy_matches: { source: 'C:/build/**/*.apk', copy: 'artifacts/**/*.apk' } } }],
        keep: ['data'],
      },
      'x/.criba.yml',
      'C:\\repo',
    );
    assert.deepEqual(rules.errors, []);
    assert.deepEqual(rules.sharedTools, ['C:/tools/jdk-21']);
    assert.equal(rules.externalPaths[1]?.what, 'Salida de Gradle');
    assert.equal(rules.discard[0]?.action, 'borrar');
    assert.equal(rules.discard[0]?.when.copyMatches?.copy, 'artifacts/**/*.apk');
  });

  it('informa errores en español con la ubicación', () => {
    const rules = parseProjectRules(
      { version: 2, evidense: [], discard: [{ path: 'x', action: 'tirar', when: { inactive_days: 'mucho' } }] },
      '.criba.yml',
      'C:\\repo',
    );
    const text = rules.errors.join('\n');
    assert.match(text, /version: la única versión soportada es 1/);
    assert.match(text, /clave desconocida «evidense»/);
    assert.match(text, /discard\[0\]\.action: tiene que ser uno de: borrar, mover/);
    assert.match(text, /discard\[0\]\.when\.inactive_days: tiene que ser un número/);
  });
});

describe('reglas generales', () => {
  it('el archivo de reglas es válido y los ids son únicos', () => {
    const rules = loadGeneralRules();
    assert.ok(rules.length >= 25);
    assert.equal(new Set(rules.map((rule) => rule.id)).size, rules.length);
    for (const rule of rules) {
      if (rule.command) assert.doesNotMatch(rule.command, /→/, `${rule.id}: command tiene que ser un comando ejecutable`);
      if (rule.action === 'borrar') assert.notEqual(rule.risk, 'alto', `${rule.id}: riesgo alto no puede sugerir borrar`);
    }
  });
});

describe('git y sesiones', () => {
  const tree = TempTree.create();
  after(() => tree.cleanup());

  it('resuelve el repo principal de un worktree y de un submódulo', () => {
    const gitdir = tree.dir('main\\.git\\worktrees\\wt');
    fs.writeFileSync(`${gitdir}\\commondir`, '../..\n');
    assert.deepEqual(resolveGitFile(gitdir), {
      kind: 'worktree',
      mainRoot: tree.path('main'),
      commonDir: tree.path('main', '.git'),
    });
    assert.equal(resolveGitFile('C:\\super\\.git\\modules\\lib').kind, 'submodule');
    assert.equal(resolveGitFile('C:\\super\\.git\\modules\\lib').mainRoot, 'C:\\super');
  });

  it('codifica rutas como Claude Code', () => {
    assert.equal(encodeClaudeProject('C:\\Users\\ana\\orca\\projects\\criba'), 'C--Users-ana-orca-projects-criba');
    assert.equal(encodeClaudeProject('C:\\a b\\Proyecto 6.1'), 'C--a-b-Proyecto-6-1');
  });

  it('recorre subcarpetas legibles de una carpeta que no se puede listar', async () => {
    tree.file('raiz\\cerrada\\paquete\\app.bin', 4096);
    const closed = tree.denyList('raiz\\cerrada');
    const { sink, result } = collectSink();
    const totals = await scanTree(
      {
        root: tree.path('raiz'),
        minDirBytes: 1,
        minFileBytes: 1024 ** 3,
        knownChildren: groupByParent([tree.path('raiz', 'cerrada', 'paquete')]),
      },
      sink,
    );
    assert.equal(totals.files, 1);
    assert.equal(result.errors[0]?.path, closed);
    assert.ok(result.dirs.some((dir) => dir.path.endsWith('\\paquete')));
  });
});
