import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { main } from '../src/cli.ts';
import { memoryIo } from '../src/cli/io.ts';
import { analyzeSnapshot } from '../src/classify/analyze.ts';
import type { Analysis } from '../src/classify/types.ts';
import { renderHtml } from '../src/report/html.ts';
import { cell, renderMarkdown } from '../src/report/markdown.ts';
import { buildReportModel, type ReportModel } from '../src/report/model.ts';
import { takeSnapshot } from '../src/scan/snapshot.ts';
import { Store } from '../src/store/db.ts';
import { TempTree } from './helpers/tree.ts';

const MiB = 1024 ** 2;
const DAY = 86_400_000;
const COLUMNS = ['Ruta', 'Tamaño', 'Última modificación', 'Qué es', 'Se regenera', 'Riesgo', 'Copia o evidencia', 'Acción sugerida'];

describe('informe', () => {
  let tree: TempTree;
  let store: Store;
  let dbFile: string;
  let analysis: Analysis;
  let model: ReportModel;
  let html: string;
  let markdown: string;
  const now = Date.now();

  before(async () => {
    tree = TempTree.create();
    const old = new Date(now - 90 * DAY);
    tree.gitDate = old.toISOString();
    tree.file("repos\\R&D's app\\package.json", '{"name":"rd"}');
    tree.file("repos\\R&D's app\\package-lock.json", '{}');
    tree.git("repos\\R&D's app", 'init', '-q');
    tree.git("repos\\R&D's app", 'add', '-A');
    tree.git("repos\\R&D's app", 'commit', '-q', '-m', 'inicial');
    tree.file("repos\\R&D's app\\node_modules\\x\\index.js", 3 * MiB);
    tree.file('home\\AppData\\Local\\npm-cache\\_cacache\\a.bin', 2 * MiB);
    tree.file('home\\AppData\\Local\\Docker\\wsl\\disk\\docker_data.vhdx', 2 * MiB);
    tree.age('repos', old);
    tree.age('home', old);

    dbFile = tree.path('datos', 'criba.db');
    store = Store.open(dbFile);
    await takeSnapshot(store, { root: tree.root, minDirBytes: MiB, minFileBytes: 100 * MiB, knownChildren: [] });
    tree.file('home\\Downloads\\nuevo\\grande.bin', 150 * MiB);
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
      },
      environmentRefs: [],
      userConfigRefs: [],
      minCandidateBytes: 0,
    });
    analysis.id = store.saveAnalysis(analysis);
    model = buildReportModel(store, snapshot, analysis, now);
    html = renderHtml(model);
    markdown = renderMarkdown(model);
  });

  after(() => {
    store?.close();
    tree?.cleanup();
  });

  it('el HTML es autocontenido y escapa las rutas', () => {
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<html lang="es">/);
    assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=|https?:\/\//i, 'sin recursos externos');
    assert.match(html, /R&amp;D&#39;s app/);
    assert.doesNotMatch(html, /R&D's app/);
  });

  it('tiene las columnas pedidas y agrupa por repositorio', () => {
    for (const column of COLUMNS) assert.ok(html.includes(`>${column}</th>`), `falta la columna ${column}`);
    const repo = html.indexOf("<h2>R&amp;D&#39;s app</h2>");
    const system = html.indexOf('<h2>Sistema y usuario</h2>');
    assert.ok(repo > 0 && system > repo, 'los repos van antes de «Sistema y usuario»');
  });

  it('termina con el total de bajo riesgo y el orden propuesto, empezando por los comandos oficiales', () => {
    const final = html.indexOf('Total y orden propuesto');
    assert.ok(final > html.indexOf('Zonas que requieren administrador'));
    assert.equal(model.plan[0]?.title, 'Comandos oficiales de bajo riesgo');
    assert.equal(model.plan[0]?.candidates[0]?.command, 'npm cache clean --force');
    assert.ok(model.totals.lowRisk >= 5 * MiB, `bajo riesgo: ${model.totals.lowRisk}`);
    assert.ok(model.plan.some((step) => step.title === 'Fuera de Criba'));
  });

  it('muestra qué creció desde la foto anterior', () => {
    assert.ok(model.previous);
    assert.ok(model.growth.some((change) => change.path.endsWith('\\nuevo')), model.growth.map((change) => change.path).join(', '));
    assert.match(html, /Qué creció desde la foto anterior \(#1/);
  });

  it('el Markdown tiene la misma tabla, agrupada, y el orden al final', () => {
    assert.ok(markdown.includes(`| ${COLUMNS.join(' | ')} | Motivo principal |`));
    assert.match(markdown, /^## R&D's app$/m);
    assert.match(markdown, /^## Sistema y usuario$/m);
    const lastHeading = [...markdown.matchAll(/^## (.+)$/gm)].at(-1)?.[1];
    assert.equal(lastHeading, 'Total y orden propuesto');
    assert.match(markdown, /1\. \*\*Comandos oficiales de bajo riesgo\*\*/);
    assert.equal(cell('a | b\nc'), 'a \\| b c');
  });

  it('criba report guarda los dos archivos', async () => {
    const out = tree.path('informes');
    const io = memoryIo();
    const code = await main(['report', '--db', dbFile, '--analysis', String(analysis.id), '--out', out], io);
    assert.equal(code, 0, io.stderr.join('\n'));
    const files = fs.readdirSync(out).sort();
    assert.equal(files.length, 2);
    assert.match(files[0] ?? '', /^informe-\d{8}-\d{4}-foto2\.html$/);
    assert.match(files[1] ?? '', /^informe-\d{8}-\d{4}-foto2\.md$/);
    assert.match(io.stdout.join('\n'), /Bajo riesgo para borrar/);
  });
});
