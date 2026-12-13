// Punto de entrada de la CLI.
import { consoleIo, type Io } from './cli/io.ts';
import { ANALYZE_HELP, analyzeCommand } from './commands/analyze.ts';
import { ERRORS_HELP, errorsCommand, SNAPSHOTS_HELP, snapshotsCommand, TOP_HELP, topCommand } from './commands/browse.ts';
import { UsageError } from './commands/common.ts';
import { DELETE_HELP, deleteCommand } from './commands/delete.ts';
import { DIFF_HELP, diffCommand } from './commands/diff.ts';
import { HANDOFF_HELP, handoffCommand, IMPORT_HELP, importCommand } from './commands/handoff.ts';
import { REPORT_HELP, reportCommand } from './commands/report.ts';
import { SCAN_HELP, scanCommand } from './commands/scan.ts';
import { INIT_HELP, initCommand, SETUP_HELP, setupCommand } from './commands/setup.ts';

type Command = { run: (args: string[], io: Io) => Promise<number>; help: string; summary: string };

export const COMMANDS: Record<string, Command> = {
  scan: { run: scanCommand, help: SCAN_HELP, summary: 'tomar una foto del disco (solo lectura)' },
  diff: { run: diffCommand, help: DIFF_HELP, summary: 'comparar dos fotos' },
  snapshots: { run: snapshotsCommand, help: SNAPSHOTS_HELP, summary: 'listar las fotos guardadas' },
  top: { run: topCommand, help: TOP_HELP, summary: 'lo más grande dentro de una ruta' },
  errors: { run: errorsCommand, help: ERRORS_HELP, summary: 'rutas que no se pudieron leer' },
  analyze: { run: analyzeCommand, help: ANALYZE_HELP, summary: 'agrupar por repositorio y clasificar candidatos' },
  report: { run: reportCommand, help: REPORT_HELP, summary: 'informe en HTML y Markdown' },
  handoff: { run: handoffCommand, help: HANDOFF_HELP, summary: 'mensaje para el agente de cada repo' },
  import: { run: importCommand, help: IMPORT_HELP, summary: 'importar los veredictos de los agentes' },
  delete: { run: deleteCommand, help: DELETE_HELP, summary: 'borrar con tu aprobación, ítem por ítem' },
  init: { run: initCommand, help: INIT_HELP, summary: 'crear un .criba.yml comentado en la raíz del repo' },
  setup: { run: setupCommand, help: SETUP_HELP, summary: 'instalar la skill de Claude Code o el fragmento para Codex' },
};

function generalHelp(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  const lines = Object.entries(COMMANDS).map(([name, command]) => `  ${name.padEnd(width)}  ${command.summary}`);
  return [
    'Criba — auditoría local del disco. Nada sale de la PC.',
    '',
    'Uso: criba <comando> [opciones]',
    '',
    ...lines,
    '',
    'Ayuda de un comando: criba <comando> --help',
  ].join('\n');
}

export async function main(argv: string[], io: Io = consoleIo()): Promise<number> {
  const [name, ...rest] = argv;
  if (!name || name === 'help' || name === '--help' || name === '-h') {
    io.out(generalHelp());
    return 0;
  }
  const command = COMMANDS[name];
  if (!command) {
    io.err(`Comando desconocido: «${name}».\n\n${generalHelp()}`);
    return 2;
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    io.out(command.help);
    return 0;
  }
  try {
    return await command.run(rest, io);
  } catch (error) {
    io.endProgress();
    if (error instanceof UsageError) {
      io.err(error.message);
      return 2;
    }
    io.err(`Error: ${error instanceof Error ? error.message : String(error)}`);
    if (process.env.CRIBA_DEBUG && error instanceof Error) io.err(error.stack ?? '');
    return 1;
  }
}
