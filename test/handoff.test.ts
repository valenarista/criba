import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { memoryIo } from '../src/cli/io.ts';
import type { Analysis, Candidate, GroupSummary } from '../src/classify/types.ts';
import { chooseAgent, newLote, VERDICT_FENCE } from '../src/handoff/message.ts';
import { extractVerdictBlocks } from '../src/handoff/verdicts.ts';
import { takeSnapshot } from '../src/scan/snapshot.ts';
import { Store } from '../src/store/db.ts';
import { TempTree } from './helpers/tree.ts';

const MiB = 1024 ** 2;

function candidate(id: string, candidatePath: string, groupKey: string, extra: Partial<Candidate> = {}): Candidate {
  return {
    id,
    path: candidatePath,
    scope: 'dir',
    groupKey,
    ruleId: 'node-modules',
    ruleSource: 'general',
    what: 'Dependencias de Node (node_modules)',
    regenerates: 'Sí, con npm install.',
    risk: 'bajo',
    action: 'borrar',
    copyOrEvidence: null,
    reasons: [{ kind: 'info', text: 'Sin cambios desde 01/01/2025 10:00.' }],
    disk: 300 * MiB,
    freeable: 300 * MiB,
    files: 1000,
    newestMtime: Date.now() - 100 * 86_400_000,
    maxPathLength: 80,
    command: null,
    shell: 'cmd',
    note: null,
    processes: [],
    ...extra,
  };
}

function group(key: string, title: string, root: string, agents: Partial<GroupSummary['agents']> = {}): GroupSummary {
  return {
    key,
    kind: 'repo',
    title,
    root,
    members: [{ root, kind: 'main', branch: 'main', merged: 'principal', dirtyFiles: 0, unpushed: 0, lastCommitAt: null, outsideScan: false, missing: false, gitErrors: [] }],
    agents: { claude: true, codex: false, claudeLastActivity: null, codexLastActivity: null, evidence: ['CLAUDE.md en 1 raíz'], ...agents },
    rulesFile: null,
    rulesErrors: [],
    externalPaths: [],
  };
}

describe('mensajes para agentes y veredictos', () => {
  let tree: TempTree;
  let store: Store;
  let dbFile: string;
  let appRoot: string;
  let out: string;
  let message: string;
  let lote: string;

  before(async () => {
    tree = TempTree.create();
    dbFile = tree.path('datos', 'criba.db');
    out = tree.path('handoff');
    appRoot = tree.dir('repos\\app');
    store = Store.open(dbFile);
    const { snapshot } = await takeSnapshot(store, { root: tree.root, minDirBytes: MiB, minFileBytes: 100 * MiB, knownChildren: [] });
    const key = appRoot.toLowerCase();
    const analysis: Analysis = {
      id: null,
      snapshotId: snapshot.id,
      root: snapshot.root,
      createdAt: Date.now(),
      groups: [
        group(key, 'app', appRoot),
        group('c:\\otro', 'otro', 'C:\\otro', { claude: false }),
        { ...group('sistema', 'Sistema y usuario', ''), kind: 'sistema', root: null },
      ],
      candidates: [
        candidate('c0000001', `${appRoot}\\node_modules`, key),
        candidate('c0000002', `${appRoot}\\dist`, key, { risk: 'medio', what: 'Salida de build' }),
        candidate('c0000003', `${appRoot}\\artifacts`, key, { risk: 'alto', action: 'conservar', copyOrEvidence: 'evidencia' }),
        candidate('c0000004', 'C:\\otro\\node_modules', 'c:\\otro', { action: 'conservar', risk: 'medio', disk: 10 * MiB }),
        candidate('c0000005', 'C:\\Users\\x\\AppData\\Local\\npm-cache', 'sistema', { command: 'npm cache clean --force' }),
      ],
      warnings: [],
      stats: { references: 0, filesRead: 0, skippedCloud: 0, repos: 2, durationMs: 1 },
    };
    analysis.id = store.saveAnalysis(analysis);
    store.close();

    const io = memoryIo();
    const code = await main(['handoff', '--db', dbFile, '--out', out], io);
    assert.equal(code, 0, io.stderr.join('\n'));
    const files = fs.readdirSync(out);
    assert.equal(files.length, 1, 'solo «app» tiene algo para revisar');
    message = fs.readFileSync(path.join(out, files[0] as string), 'utf8');
    lote = (files[0] as string).replace(/\.md$/, '');
    store = Store.open(dbFile);
  });

  after(() => {
    store?.close();
    tree?.cleanup();
  });

  const respond = (fill: (items: Array<Record<string, unknown>>) => void, prose = 'Revisé todo.'): string => {
    const block = extractVerdictBlocks(message)[0] as string;
    const data = JSON.parse(block) as { items: Array<Record<string, unknown>> };
    fill(data.items);
    const file = tree.path(`respuesta-${Math.random().toString(16).slice(2)}.md`);
    fs.writeFileSync(file, `${prose}\n\n\`\`\`${VERDICT_FENCE}\n${JSON.stringify(data, null, 2)}\n\`\`\`\n`);
    return file;
  };

  it('elige el agente detectado y arma lotes legibles', () => {
    assert.equal(chooseAgent(group('a', 'a', 'C:\\a')).agent, 'Claude Code');
    assert.equal(chooseAgent(group('a', 'a', 'C:\\a', { codex: true, claudeLastActivity: 1, codexLastActivity: 2 })).agent, 'Codex');
    assert.equal(chooseAgent(group('a', 'a', 'C:\\a', { claude: false })).agent, null);
    assert.match(newLote('Proyecto Lógica 2', new Date(2026, 10, 29, 9, 5).getTime()), /^20261129-0905-proyecto-logica-2-[0-9a-f]{4}$/);
  });

  it('el mensaje pide revisión sin borrar, con la evidencia y una plantilla importable', () => {
    assert.match(message, /^# Revisión antes de liberar espacio: app \(lote /);
    assert.match(message, /Para: Claude Code — CLAUDE\.md en 1 raíz/);
    assert.match(message, /\*\*No borres, muevas ni modifiques nada\.\*\*/);
    assert.match(message, /### c0000001 — Dependencias de Node/);
    assert.match(message, /Sin cambios desde 01\/01\/2025/);
    assert.doesNotMatch(message, /c0000003/, 'lo que se conserva no va, salvo con --include-kept');
    for (const check of ['Referencias', 'Trabajo activo', 'Worktrees', 'Evidencia']) assert.match(message, new RegExp(`\\*\\*${check}\\*\\*`));
    const template = JSON.parse(extractVerdictBlocks(message)[0] as string) as { lote: string; items: Array<{ id: string; veredicto: string }> };
    assert.equal(template.lote, lote);
    assert.deepEqual(template.items.map((item) => item.id), ['c0000001', 'c0000002']);
    assert.ok(template.items.every((item) => item.veredicto === ''));
    assert.equal(store.getHandoff(lote)?.items.length, 2);
  });

  it('importa los veredictos con su motivo', async () => {
    const file = respond((items) => {
      Object.assign(items[0] as object, { veredicto: 'borrar', motivo: 'Nadie lo nombra; npm ci lo recrea.', comprobado: ['referencias', 'trabajo_activo', 'worktrees', 'evidencia'] });
      Object.assign(items[1] as object, { veredicto: 'Conservar', motivo: 'scripts/deploy.ps1:4 copia dist al servidor.', comprobado: ['referencias'] });
    });
    const io = memoryIo();
    assert.equal(await main(['import', file, '--db', dbFile], io), 0, io.stdout.join('\n'));
    const output = io.stdout.join('\n');
    assert.match(output, /2 veredictos importados/);
    assert.match(output, /c0000002: no indicó haber comprobado: trabajo_activo, worktrees, evidencia/);
    assert.match(output, /c0000002: el agente dice conservar; Criba no lo va a ofrecer para borrar sin una confirmación reforzada/);
    assert.equal(store.latestVerdict('c0000001')?.verdict, 'borrar');
    assert.equal(store.latestVerdict('c0000002')?.verdict, 'conservar');
    assert.equal(store.latestVerdict('c0000002')?.reason, 'scripts/deploy.ps1:4 copia dist al servidor.');
  });

  it('rechaza el bloque entero si hay errores, y explica cada uno', async () => {
    const cases: Array<[string, (items: Array<Record<string, unknown>>) => void, RegExp]> = [
      ['veredicto inválido', (items) => Object.assign(items[0] as object, { veredicto: 'tirar', motivo: 'x' }), /veredicto inválido «tirar»/],
      ['sin motivo', (items) => Object.assign(items[0] as object, { veredicto: 'borrar', motivo: ' ' }), /c0000001: falta el motivo/],
      ['sin veredicto', (items) => Object.assign(items[0] as object, { veredicto: '', motivo: 'x' }), /c0000001: falta el veredicto/],
      ['ruta cambiada', (items) => Object.assign(items[0] as object, { ruta: 'C:\\otra', veredicto: 'borrar', motivo: 'x' }), /la ruta no coincide/],
      ['id ajeno', (items) => items.push({ id: 'c9999999', ruta: 'C:\\x', veredicto: 'borrar', motivo: 'x' }), /el id «c9999999» no es de este lote/],
    ];
    for (const [label, fill, expected] of cases) {
      const file = respond((items) => {
        for (const item of items) Object.assign(item, { veredicto: 'dudoso', motivo: 'sin revisar' });
        fill(items);
      });
      const io = memoryIo();
      assert.equal(await main(['import', file, '--db', dbFile], io), 1, label);
      const output = io.stdout.join('\n');
      assert.match(output, /No se importó nada de este bloque/, label);
      assert.match(output, expected, label);
    }
    assert.equal(store.latestVerdict('c0000001')?.verdict, 'borrar', 'los bloques rechazados no cambian nada');
  });

  it('informa JSON inválido, lotes desconocidos y textos sin bloque', async () => {
    const broken = tree.path('roto.md');
    fs.writeFileSync(broken, `\`\`\`${VERDICT_FENCE}\n{ "lote": "${lote}", "items": [ ], }\n\`\`\`\n`);
    let io = memoryIo();
    assert.equal(await main(['import', broken, '--db', dbFile], io), 1);
    assert.match(io.stdout.join('\n'), /No es JSON válido/);

    const unknown = tree.path('ajeno.md');
    fs.writeFileSync(unknown, `\`\`\`${VERDICT_FENCE}\n{ "criba": 1, "lote": "20990101-0000-x-0000", "items": [] }\n\`\`\`\n`);
    io = memoryIo();
    assert.equal(await main(['import', unknown, '--db', dbFile], io), 1);
    assert.match(io.stdout.join('\n'), /El lote 20990101-0000-x-0000 no existe/);

    const none = tree.path('nada.md');
    fs.writeFileSync(none, 'Listo, revisé todo y está bien.');
    io = memoryIo();
    assert.equal(await main(['import', none, '--db', dbFile], io), 1);
    assert.match(io.stderr.join('\n'), /No encontré ningún bloque/);
  });

  it('acepta un bloque ```json si el agente cambió la etiqueta', () => {
    const text = 'Respuesta:\n```json\n{"lote": "x", "items": []}\n```\n';
    assert.deepEqual(extractVerdictBlocks(text), ['{"lote": "x", "items": []}\n']);
  });

  it('--include-kept suma lo que se conserva para que el agente lo revise; --list muestra el estado', async () => {
    const io = memoryIo();
    assert.equal(await main(['handoff', '--db', dbFile, '--out', out, '--group', 'app', '--include-kept', '--print'], io), 0);
    const output = io.stdout.join('\n');
    assert.match(output, /### c0000003 — /);
    assert.match(output, /Copia o evidencia: evidencia/);
    const list = memoryIo();
    assert.equal(await main(['handoff', '--db', dbFile, '--list'], list), 0);
    assert.match(list.stdout.join('\n'), /2\/2: 1 borrar, 1 conservar, 0 dudoso/);
    assert.match(list.stdout.join('\n'), /pendientes/);
  });
});
