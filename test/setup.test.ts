// Skill, fragmento para AGENTS.md y plantilla de .criba.yml: contenido coherente con la CLI e
// instalación sin tocar nada fuera de su lugar.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import YAML from 'yaml';
import { COMMANDS, main } from '../src/cli.ts';
import { memoryIo } from '../src/cli/io.ts';
import { CHECKS } from '../src/handoff/message.ts';
import { extractPaths } from '../src/repos/references.ts';
import { parseProjectRules } from '../src/rules/schema.ts';
import {
  AGENTS_FRAGMENT_FILE,
  CRIBA_YML_TEMPLATE,
  FRAGMENT_END,
  FRAGMENT_START,
  initProject,
  installSkill,
  readAsset,
  SKILL_FILE,
  upsertFragment,
  writeAgentsFragment,
} from '../src/setup/install.ts';
import { TempTree } from './helpers/tree.ts';

const skill = readAsset(SKILL_FILE);
const fragment = readAsset(AGENTS_FRAGMENT_FILE);
const template = readAsset(CRIBA_YML_TEMPLATE);

/** Activa los ejemplos comentados de la plantilla: líneas «# clave:», «#   - …» o «#     clave: …». */
function uncommentExamples(text: string): string {
  return text
    .split('\n')
    .map((line) => (/^# (?=[a-z_]+:|\s+[-a-z_]|- )/.test(line) ? line.slice(2) : line))
    .join('\n');
}

describe('skill, fragmento y plantilla', () => {
  it('la skill tiene el encabezado que espera Claude Code', () => {
    const match = /^---\r?\nname: criba\r?\ndescription: (.+)\r?\n---\r?\n/.exec(skill);
    assert.ok(match, 'frontmatter con name y description');
    const description = match[1] ?? '';
    assert.ok(description.length > 100 && description.length <= 1024, `descripción de ${description.length} caracteres`);
    assert.match(description, /liberar espacio/i);
    assert.match(description, /criba handoff/);
  });

  it('solo nombran comandos de Criba que existen (delete llega en la fase 6)', () => {
    const known = new Set([...Object.keys(COMMANDS), 'delete']);
    for (const [name, text] of [['skill', skill], ['fragmento', fragment]] as const) {
      const used = [...text.matchAll(/\bcriba ([a-z]+)\b/g)].map((match) => match[1] ?? '');
      assert.ok(used.length > 0, name);
      for (const command of used) assert.ok(known.has(command), `${name}: «criba ${command}» no existe`);
    }
  });

  it('usan los nombres de comprobación que acepta criba import', () => {
    for (const check of CHECKS) {
      assert.ok(skill.includes(`"${check}"`), `skill: ${check}`);
      assert.ok(fragment.includes(`"${check}"`), `fragmento: ${check}`);
    }
  });

  it('el fragmento no nombra rutas: en el AGENTS.md de un proyecto contarían como usos reales', () => {
    assert.ok(fragment.startsWith(FRAGMENT_START));
    assert.ok(fragment.trimEnd().endsWith(FRAGMENT_END));
    const paths = fragment.split('\n').flatMap((line) => extractPaths(line));
    assert.deepEqual(paths, []);
  });

  it('la plantilla solo nombra rutas de ejemplo', () => {
    const paths = template.split('\n').flatMap((line) => extractPaths(line));
    assert.ok(paths.length > 0);
    for (const found of paths) assert.match(found, /^C:\\ejemplo\\/i, found);
  });

  it('la plantilla es válida tal cual y con todos los ejemplos activados', () => {
    const plain = parseProjectRules(YAML.parse(template), '.criba.yml', 'C:\\repos\\app');
    assert.deepEqual(plain.errors, []);
    assert.deepEqual(plain.evidence, ['artifacts/**']);

    const full = parseProjectRules(YAML.parse(uncommentExamples(template)), '.criba.yml', 'C:\\repos\\app');
    assert.deepEqual(full.errors, []);
    assert.equal(full.sharedTools.length, 1);
    assert.equal(full.externalPaths.length, 1);
    assert.equal(full.discard.length, 2);
    assert.ok(full.discard[0]?.when.copyMatches);
    assert.equal(full.discard[1]?.action, 'mover');
    assert.equal(full.discard[1]?.when.olderThanDays, 90);
    assert.deepEqual(full.keep, ['data/**']);
    assert.deepEqual(full.ignoreReferences, ['docs/**']);
  });
});

describe('fragmento entre marcadores', () => {
  const block = `${FRAGMENT_START}\nnuevo\n${FRAGMENT_END}\n`;

  it('crea, agrega al final y actualiza sin tocar lo de afuera', () => {
    assert.deepEqual(upsertFragment(null, block), { text: block, change: 'creado' });

    const mine = '# Mis reglas\n\nNo tocar.\n';
    const appended = upsertFragment(mine, block);
    assert.equal(appended.change, 'agregado');
    assert.equal(appended.text, `${mine}\n${block}`);

    const withOld = `# Antes\n\n${FRAGMENT_START}\nviejo\n${FRAGMENT_END}\n\n# Después\n`;
    const updated = upsertFragment(withOld, block);
    assert.equal(updated.change, 'actualizado');
    assert.equal(updated.text, `# Antes\n\n${FRAGMENT_START}\nnuevo\n${FRAGMENT_END}\n\n# Después\n`);
    assert.equal(upsertFragment(updated.text, block).change, 'sin cambios');
  });

  it('respeta los finales de línea CRLF', () => {
    const crlf = '# Reglas\r\n';
    const { text } = upsertFragment(crlf, block);
    assert.equal(text, `# Reglas\r\n\r\n${FRAGMENT_START}\r\nnuevo\r\n${FRAGMENT_END}\r\n`);
    assert.equal(upsertFragment(text, block).change, 'sin cambios');
  });

  it('con marcadores rotos o repetidos no toca nada', () => {
    assert.throws(() => upsertFragment(`${FRAGMENT_START}\nsin fin\n`, block), /incompletos o repetidos/);
    assert.throws(() => upsertFragment(`${FRAGMENT_END}\n${FRAGMENT_START}\n`, block), /incompletos o repetidos/);
    assert.throws(() => upsertFragment(`${block}${block}`, block), /incompletos o repetidos/);
    assert.throws(() => upsertFragment('', 'sin marcadores'), /tiene que empezar/);
  });
});

describe('instalación', () => {
  let tree: TempTree;

  before(() => {
    tree = TempTree.create();
  });

  after(() => tree?.cleanup());

  it('la skill se instala, no se reescribe si está al día y guarda la anterior si cambió', () => {
    const dir = tree.path('claude', 'skills', 'criba');
    assert.equal(installSkill(dir).change, 'creado');
    assert.equal(fs.readFileSync(tree.path('claude', 'skills', 'criba', 'SKILL.md'), 'utf8'), skill);
    assert.equal(installSkill(dir).change, 'sin cambios');

    fs.writeFileSync(tree.path('claude', 'skills', 'criba', 'SKILL.md'), 'editada a mano');
    const result = installSkill(dir);
    assert.equal(result.change, 'actualizado');
    assert.equal(fs.readFileSync(result.backup ?? '', 'utf8'), 'editada a mano');
    assert.equal(fs.readFileSync(result.file, 'utf8'), skill);
  });

  it('el fragmento crea el AGENTS.md o se agrega al existente', () => {
    const fresh = tree.path('codex', 'AGENTS.md');
    assert.equal(writeAgentsFragment(fresh).change, 'creado');
    assert.equal(fs.readFileSync(fresh, 'utf8'), fragment);
    assert.equal(writeAgentsFragment(fresh).change, 'sin cambios');

    const project = tree.file('proyecto\\AGENTS.md', '# Proyecto\n\nUsá pnpm.\n');
    assert.equal(writeAgentsFragment(project).change, 'agregado');
    const text = fs.readFileSync(project, 'utf8');
    assert.ok(text.startsWith('# Proyecto\n\nUsá pnpm.\n\n<!-- criba:inicio -->'));
  });

  it('init crea el .criba.yml en la raíz del repo y nunca lo pisa', () => {
    tree.file('repo\\src\\index.js', '');
    tree.git('repo', 'init', '-q');
    const { file, root } = initProject(tree.path('repo', 'src'));
    assert.equal(root, tree.path('repo'));
    assert.equal(fs.readFileSync(file, 'utf8'), template);
    assert.throws(() => initProject(tree.path('repo')), /Ya existe/);
    assert.throws(() => initProject(tree.dir('suelta')), /no está dentro de un repositorio git/);
  });

  it('la CLI instala, muestra con --print sin escribir y rechaza destinos desconocidos', async () => {
    const io = memoryIo();
    const dir = tree.path('cli', 'skill');
    assert.equal(await main(['setup', 'claude', '--dir', dir], io), 0, io.stderr.join('\n'));
    assert.match(io.stdout.join('\n'), /Skill instalada/);

    const agents = tree.path('cli', 'AGENTS.md');
    assert.equal(await main(['setup', 'codex', agents], io), 0, io.stderr.join('\n'));
    assert.ok(fs.existsSync(agents));

    const printed = memoryIo();
    assert.equal(await main(['setup', 'codex', tree.path('cli', 'otro.md'), '--print'], printed), 0);
    assert.equal(printed.stdout.join('\n'), fragment.trimEnd());
    assert.equal(fs.existsSync(tree.path('cli', 'otro.md')), false);
    assert.equal(await main(['init', '--print'], printed), 0);

    const bad = memoryIo();
    assert.equal(await main(['setup', 'cursor'], bad), 2);
    assert.match(bad.stderr.join('\n'), /Destino desconocido/);
    assert.equal(await main(['setup', 'codex', 'a.md', 'b.md'], bad), 2);
    assert.match(bad.stderr.join('\n'), /un solo AGENTS\.md/);
  });
});
