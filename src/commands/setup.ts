// criba init y criba setup: plantilla de .criba.yml, skill de Claude Code y fragmento para AGENTS.md.
import path from 'node:path';
import type { Io } from '../cli/io.ts';
import {
  AGENTS_FRAGMENT_FILE,
  CRIBA_YML_TEMPLATE,
  defaultCodexAgentsFile,
  defaultSkillDir,
  FRAGMENT_END,
  FRAGMENT_START,
  initProject,
  installSkill,
  readAsset,
  SetupError,
  SKILL_FILE,
  writeAgentsFragment,
} from '../setup/install.ts';
import { parse, UsageError } from './common.ts';

export const INIT_HELP = `criba init [carpeta] — crea un .criba.yml comentado en la raíz del repo

  carpeta   cualquier carpeta del repo (por defecto, la actual); el archivo va en la raíz
  --print   mostrar la plantilla sin escribir nada

No pisa un .criba.yml existente.`;

export const SETUP_HELP = `criba setup <claude|codex> — instrucciones de Criba para los agentes

  criba setup claude [--dir <carpeta>]  skill de Claude Code en ~/.claude/skills/criba
                                        (o en $CLAUDE_CONFIG_DIR/skills/criba)
  criba setup codex [archivo]           fragmento en el AGENTS.md global de Codex,
                                        ~/.codex/AGENTS.md (o $CODEX_HOME/AGENTS.md),
                                        o en el AGENTS.md que indiques

  --print   mostrar el contenido sin escribir nada

Si la skill instalada era distinta, queda una copia en SKILL.md.bak. El fragmento va entre
${FRAGMENT_START} y ${FRAGMENT_END}: el resto del archivo no se toca.`;

export async function initCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, { print: { type: 'boolean' } });
  if (positionals.length > 1) throw new UsageError('Indicá una sola carpeta.');
  if (values.print) {
    io.out(readAsset(CRIBA_YML_TEMPLATE).trimEnd());
    return 0;
  }
  try {
    const { file } = initProject(path.resolve(positionals[0] ?? '.'));
    io.out(`Se creó ${file}.`);
    io.out('Completalo con la evidencia, las herramientas y las carpetas externas del proyecto; «criba analyze» lo aplica.');
    return 0;
  } catch (error) {
    if (error instanceof SetupError) throw new UsageError(error.message);
    throw error;
  }
}

export async function setupCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, { dir: { type: 'string' }, print: { type: 'boolean' } });
  const [target, ...rest] = positionals;
  try {
    if (target === 'claude') {
      if (rest.length > 0) throw new UsageError('«criba setup claude» no recibe archivos; usá --dir para otra carpeta.');
      if (values.print) {
        io.out(readAsset(SKILL_FILE).trimEnd());
        return 0;
      }
      const { file, change, backup } = installSkill(path.resolve(values.dir ?? defaultSkillDir()));
      if (change === 'sin cambios') io.out(`La skill ya estaba al día: ${file}`);
      else io.out(`Skill ${change === 'creado' ? 'instalada' : 'actualizada'}: ${file}${backup ? ` (la anterior quedó en ${backup})` : ''}`);
      io.out('Las sesiones nuevas de Claude Code ya la tienen disponible.');
      return 0;
    }
    if (target === 'codex') {
      if (values.dir) throw new UsageError('--dir es solo para «criba setup claude».');
      if (rest.length > 1) throw new UsageError('Indicá un solo AGENTS.md.');
      if (values.print) {
        io.out(readAsset(AGENTS_FRAGMENT_FILE).trimEnd());
        return 0;
      }
      const { file, change } = writeAgentsFragment(path.resolve(rest[0] ?? defaultCodexAgentsFile()));
      const messages = {
        creado: `Se creó ${file} con el fragmento de Criba.`,
        agregado: `Fragmento de Criba agregado al final de ${file}.`,
        actualizado: `Fragmento de Criba actualizado en ${file}.`,
        'sin cambios': `El fragmento ya estaba al día en ${file}.`,
      } as const;
      io.out(messages[change]);
      return 0;
    }
    throw new UsageError(target ? `Destino desconocido: «${target}».\n\n${SETUP_HELP}` : SETUP_HELP);
  } catch (error) {
    if (error instanceof SetupError) throw new UsageError(error.message);
    throw error;
  }
}
