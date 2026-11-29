#!/usr/bin/env node
// Lanzador: Node 22.18+ ejecuta TypeScript directo (type stripping), sin paso de build.
// Se silencian solo los avisos ExperimentalWarning (node:sqlite, type stripping).
process.env.UV_THREADPOOL_SIZE ??= '16';
const previous = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name === 'ExperimentalWarning') return;
  for (const listener of previous) listener(warning);
});
const { main } = await import('../src/cli.ts');
process.exitCode = await main(process.argv.slice(2));
