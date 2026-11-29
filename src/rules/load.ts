// Carga de reglas: generales (src/rules/general.yml) y de proyecto (.criba.yml en la raíz del repo).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { isCloudOnly } from '../repos/references.ts';
import { parseGeneralRules, parseProjectRules, type GeneralRule, type ProjectRules } from './schema.ts';

export const GENERAL_RULES_FILE = fileURLToPath(new URL('./general.yml', import.meta.url));

export function loadGeneralRules(file = GENERAL_RULES_FILE): GeneralRule[] {
  return parseGeneralRules(YAML.parse(fs.readFileSync(file, 'utf8')), file);
}

export function loadProjectRules(root: string): ProjectRules | null {
  const file = path.join(root, '.criba.yml');
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (isCloudOnly(stats)) {
    const rules = parseProjectRules(null, file, root);
    rules.errors.push(`${file}: está solo en la nube (OneDrive); no se leyó para no descargarlo.`);
    return rules;
  }
  try {
    return parseProjectRules(YAML.parse(fs.readFileSync(file, 'utf8')), file, root);
  } catch (error) {
    const rules = parseProjectRules(null, file, root);
    rules.errors.push(`${file}: no es YAML válido: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    return rules;
  }
}
