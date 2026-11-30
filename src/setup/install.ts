// Skill de Claude Code, fragmento para AGENTS.md y plantilla de .criba.yml: dónde están y cómo
// se instalan. Lo único que se escribe es el archivo de destino (y una copia de la skill anterior).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKILL_FILE = fileURLToPath(new URL('../../skill/SKILL.md', import.meta.url));
export const AGENTS_FRAGMENT_FILE = fileURLToPath(new URL('../../templates/AGENTS.criba.md', import.meta.url));
export const CRIBA_YML_TEMPLATE = fileURLToPath(new URL('../../templates/criba.yml', import.meta.url));

export const FRAGMENT_START = '<!-- criba:inicio -->';
export const FRAGMENT_END = '<!-- criba:fin -->';

export type Change = 'creado' | 'agregado' | 'actualizado' | 'sin cambios';

export class SetupError extends Error {}

/** Carpeta de la skill: $CLAUDE_CONFIG_DIR/skills/criba o ~/.claude/skills/criba. */
export function defaultSkillDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'skills', 'criba');
}

/** AGENTS.md global de Codex: $CODEX_HOME/AGENTS.md o ~/.codex/AGENTS.md. */
export function defaultCodexAgentsFile(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.join(env.CODEX_HOME || path.join(home, '.codex'), 'AGENTS.md');
}

export function readAsset(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/**
 * Agrega el fragmento al final o reemplaza el que ya está entre los marcadores. Lo que está
 * fuera de los marcadores queda igual, incluidos los finales de línea (CRLF si el archivo los usa).
 */
export function upsertFragment(existing: string | null, fragment: string): { text: string; change: Change } {
  const block = fragment.replace(/\r\n/g, '\n').trimEnd();
  if (!block.startsWith(FRAGMENT_START) || !block.endsWith(FRAGMENT_END)) {
    throw new SetupError(`El fragmento tiene que empezar con ${FRAGMENT_START} y terminar con ${FRAGMENT_END}.`);
  }
  if (existing === null) return { text: `${block}\n`, change: 'creado' };
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const body = block.replace(/\n/g, eol);
  const starts = count(existing, FRAGMENT_START);
  const ends = count(existing, FRAGMENT_END);
  if (starts === 0 && ends === 0) {
    const separator = existing === '' || existing.endsWith(eol + eol) ? '' : existing.endsWith(eol) ? eol : eol + eol;
    return { text: `${existing}${separator}${body}${eol}`, change: 'agregado' };
  }
  const start = existing.indexOf(FRAGMENT_START);
  const end = existing.indexOf(FRAGMENT_END);
  if (starts !== 1 || ends !== 1 || end < start) {
    throw new SetupError(`Los marcadores ${FRAGMENT_START} y ${FRAGMENT_END} están incompletos o repetidos: corregilos a mano.`);
  }
  const text = existing.slice(0, start) + body + existing.slice(end + FRAGMENT_END.length);
  return { text, change: text === existing ? 'sin cambios' : 'actualizado' };
}

/** Escribe el fragmento en un AGENTS.md (lo crea si no existe). */
export function writeAgentsFragment(file: string, fragment = readAsset(AGENTS_FRAGMENT_FILE)): { file: string; change: Change } {
  const { text, change } = upsertFragment(readIfExists(file), fragment);
  if (change !== 'sin cambios') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  }
  return { file, change };
}

/** Instala la skill. Si la instalada es distinta, la guarda en SKILL.md.bak antes de reemplazarla. */
export function installSkill(dir: string, skill = readAsset(SKILL_FILE)): { file: string; change: Change; backup: string | null } {
  const file = path.join(dir, 'SKILL.md');
  const current = readIfExists(file);
  if (current === skill) return { file, change: 'sin cambios', backup: null };
  fs.mkdirSync(dir, { recursive: true });
  let backup: string | null = null;
  if (current !== null) {
    backup = `${file}.bak`;
    fs.writeFileSync(backup, current, 'utf8');
  }
  fs.writeFileSync(file, skill, 'utf8');
  return { file, change: current === null ? 'creado' : 'actualizado', backup };
}

/** Raíz del repo o worktree que contiene `start` (la carpeta con `.git`, sea carpeta o archivo). */
export function findRepoRoot(start: string): string | null {
  let current = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Crea el .criba.yml de la plantilla en la raíz del repo. Nunca pisa uno existente. */
export function initProject(folder: string, template = readAsset(CRIBA_YML_TEMPLATE)): { file: string; root: string } {
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new SetupError(`No existe la carpeta ${folder}.`);
  const root = findRepoRoot(folder);
  if (!root) {
    throw new SetupError(`${path.resolve(folder)} no está dentro de un repositorio git: el .criba.yml va en la raíz del repo.`);
  }
  const file = path.join(root, '.criba.yml');
  if (fs.existsSync(file)) throw new SetupError(`Ya existe ${file}; no se pisa. La plantilla está en «criba init --print».`);
  fs.writeFileSync(file, template, { encoding: 'utf8', flag: 'wx' });
  return { file, root };
}
