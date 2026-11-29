// Tipos y validación de las reglas generales y de los .criba.yml de cada proyecto.
// Los errores se informan en español con la ubicación de la clave.

export type Risk = 'bajo' | 'medio' | 'alto';
export type Action = 'borrar' | 'mover' | 'conservar';
export type RuleScope = 'proyecto' | 'sistema' | 'cualquiera';

export const RISKS: readonly Risk[] = ['bajo', 'medio', 'alto'];
export const ACTIONS: readonly Action[] = ['borrar', 'mover', 'conservar'];

export type Matcher =
  | { type: 'path'; paths: string[] }
  | { type: 'dir-name'; names: string[]; parentHas: string[]; gitIgnored: boolean; notInside: string[] }
  | { type: 'old-entries'; path: string; olderThanDays: number }
  | { type: 'files'; path: string; patterns: string[]; olderThanDays: number; minBytes: number }
  | { type: 'suffix'; suffix: string; contains: string }
  | { type: 'venv' }
  | { type: 'worktree' }
  | { type: 'evidence'; names: string[] }
  | { type: 'unknown-root' };

export interface Conditions {
  inactiveDays?: number;
  olderThanDays?: number;
  branchMerged?: boolean;
  copyMatches?: { source: string; copy: string };
}

export interface GeneralRule {
  id: string;
  what: string;
  scope: RuleScope;
  match: Matcher;
  when: Conditions;
  regenerates: string;
  risk: Risk;
  action: Action;
  command: string | null;
  shell: 'cmd' | 'powershell';
  note: string | null;
  processes: string[];
  /** Herramienta que el propio candidato es (no cuenta como «contiene una herramienta»). */
  tool: string | null;
  activityMatters: boolean;
}

export interface DiscardRule {
  path: string;
  what: string | null;
  regenerate: string | null;
  when: Conditions;
  action: 'borrar' | 'mover';
}

export interface ProjectRules {
  file: string;
  root: string;
  evidence: string[];
  sharedTools: string[];
  externalPaths: Array<{ path: string; what: string | null }>;
  discard: DiscardRule[];
  keep: string[];
  /** Archivos del repo que no cuentan como referencias (documentación de ejemplo, fixtures de tests…). */
  ignoreReferences: string[];
  errors: string[];
}

export class RuleError extends Error {}

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Checker {
  readonly errors: string[] = [];
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  fail(where: string, message: string): void {
    this.errors.push(`${this.file}: ${where}: ${message}`);
  }

  keys(value: Obj, where: string, allowed: readonly string[]): void {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) this.fail(where, `clave desconocida «${key}» (válidas: ${allowed.join(', ')})`);
    }
  }

  string(value: unknown, where: string, required = true): string | null {
    if (value === undefined || value === null) {
      if (required) this.fail(where, 'falta el valor');
      return null;
    }
    if (typeof value !== 'string' || value.trim() === '') {
      this.fail(where, 'tiene que ser un texto');
      return null;
    }
    return value;
  }

  strings(value: unknown, where: string, required = false): string[] {
    if (value === undefined || value === null) {
      if (required) this.fail(where, 'falta la lista');
      return [];
    }
    if (typeof value === 'string') return [value];
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      this.fail(where, 'tiene que ser una lista de textos');
      return [];
    }
    return value as string[];
  }

  number(value: unknown, where: string): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      this.fail(where, 'tiene que ser un número positivo');
      return undefined;
    }
    return value;
  }

  boolean(value: unknown, where: string, fallback: boolean): boolean {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'boolean') {
      this.fail(where, 'tiene que ser true o false');
      return fallback;
    }
    return value;
  }

  oneOf<T extends string>(value: unknown, where: string, options: readonly T[], fallback: T): T {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string' || !options.includes(value as T)) {
      this.fail(where, `tiene que ser uno de: ${options.join(', ')}`);
      return fallback;
    }
    return value as T;
  }

  conditions(value: unknown, where: string): Conditions {
    if (value === undefined || value === null) return {};
    if (!isObj(value)) {
      this.fail(where, 'tiene que ser un objeto');
      return {};
    }
    this.keys(value, where, ['inactive_days', 'older_than_days', 'branch_merged', 'copy_matches']);
    const conditions: Conditions = {};
    const inactive = this.number(value.inactive_days, `${where}.inactive_days`);
    if (inactive !== undefined) conditions.inactiveDays = inactive;
    const older = this.number(value.older_than_days, `${where}.older_than_days`);
    if (older !== undefined) conditions.olderThanDays = older;
    if (value.branch_merged !== undefined) conditions.branchMerged = this.boolean(value.branch_merged, `${where}.branch_merged`, true);
    if (value.copy_matches !== undefined) {
      const copy = value.copy_matches;
      if (!isObj(copy)) {
        this.fail(`${where}.copy_matches`, 'tiene que tener «source» y «copy»');
      } else {
        this.keys(copy, `${where}.copy_matches`, ['source', 'copy']);
        const source = this.string(copy.source, `${where}.copy_matches.source`);
        const target = this.string(copy.copy, `${where}.copy_matches.copy`);
        if (source && target) conditions.copyMatches = { source, copy: target };
      }
    }
    return conditions;
  }
}

function parseMatcher(check: Checker, value: unknown, where: string): Matcher | null {
  if (!isObj(value)) {
    check.fail(where, 'tiene que ser un objeto con «type»');
    return null;
  }
  switch (value.type) {
    case 'path':
      check.keys(value, where, ['type', 'paths']);
      return { type: 'path', paths: check.strings(value.paths, `${where}.paths`, true) };
    case 'dir-name':
      check.keys(value, where, ['type', 'names', 'parent_has', 'git_ignored', 'not_inside']);
      return {
        type: 'dir-name',
        names: check.strings(value.names, `${where}.names`, true),
        parentHas: check.strings(value.parent_has, `${where}.parent_has`),
        gitIgnored: check.boolean(value.git_ignored, `${where}.git_ignored`, false),
        notInside: check.strings(value.not_inside, `${where}.not_inside`),
      };
    case 'old-entries':
      check.keys(value, where, ['type', 'path', 'older_than_days']);
      return {
        type: 'old-entries',
        path: check.string(value.path, `${where}.path`) ?? '',
        olderThanDays: check.number(value.older_than_days, `${where}.older_than_days`) ?? 7,
      };
    case 'files':
      check.keys(value, where, ['type', 'path', 'patterns', 'older_than_days', 'min_bytes']);
      return {
        type: 'files',
        path: check.string(value.path, `${where}.path`) ?? '',
        patterns: check.strings(value.patterns, `${where}.patterns`, true),
        olderThanDays: check.number(value.older_than_days, `${where}.older_than_days`) ?? 30,
        minBytes: check.number(value.min_bytes, `${where}.min_bytes`) ?? 0,
      };
    case 'suffix':
      check.keys(value, where, ['type', 'suffix', 'contains']);
      return {
        type: 'suffix',
        suffix: check.string(value.suffix, `${where}.suffix`) ?? '',
        contains: check.string(value.contains, `${where}.contains`) ?? '',
      };
    case 'venv':
    case 'worktree':
    case 'unknown-root':
      check.keys(value, where, ['type']);
      return { type: value.type };
    case 'evidence':
      check.keys(value, where, ['type', 'names']);
      return { type: 'evidence', names: check.strings(value.names, `${where}.names`, true) };
    default:
      check.fail(`${where}.type`, `tipo desconocido «${String(value.type)}»`);
      return null;
  }
}

export function parseGeneralRules(data: unknown, file: string): GeneralRule[] {
  const check = new Checker(file);
  if (!isObj(data) || !Array.isArray(data.rules)) throw new RuleError(`${file}: falta la lista «rules»`);
  const ids = new Set<string>();
  const rules: GeneralRule[] = [];
  data.rules.forEach((raw: unknown, index: number) => {
    const where = `rules[${index}]`;
    if (!isObj(raw)) {
      check.fail(where, 'tiene que ser un objeto');
      return;
    }
    check.keys(raw, where, [
      'id', 'what', 'scope', 'match', 'when', 'regenerates', 'risk', 'action', 'command', 'shell', 'note', 'processes', 'tool',
      'activity_matters',
    ]);
    const id = check.string(raw.id, `${where}.id`) ?? `regla-${index}`;
    if (ids.has(id)) check.fail(`${where}.id`, `id repetido «${id}»`);
    ids.add(id);
    const match = parseMatcher(check, raw.match, `${where}.match`);
    if (!match) return;
    rules.push({
      id,
      what: check.string(raw.what, `${where}.what`) ?? id,
      scope: check.oneOf(raw.scope, `${where}.scope`, ['proyecto', 'sistema', 'cualquiera'] as const, 'cualquiera'),
      match,
      when: check.conditions(raw.when, `${where}.when`),
      regenerates: check.string(raw.regenerates, `${where}.regenerates`) ?? 'Desconocido.',
      risk: check.oneOf(raw.risk, `${where}.risk`, RISKS, 'alto'),
      action: check.oneOf(raw.action, `${where}.action`, ACTIONS, 'conservar'),
      command: check.string(raw.command, `${where}.command`, false),
      shell: check.oneOf(raw.shell, `${where}.shell`, ['cmd', 'powershell'] as const, 'cmd'),
      note: check.string(raw.note, `${where}.note`, false),
      processes: check.strings(raw.processes, `${where}.processes`),
      tool: check.string(raw.tool, `${where}.tool`, false),
      activityMatters: check.boolean(raw.activity_matters, `${where}.activity_matters`, true),
    });
  });
  if (check.errors.length > 0) throw new RuleError(check.errors.join('\n'));
  return rules;
}

/** Valida un .criba.yml. Los errores no cortan el análisis: quedan en `errors` y se informan. */
export function parseProjectRules(data: unknown, file: string, root: string): ProjectRules {
  const check = new Checker(file);
  const rules: ProjectRules = {
    file,
    root,
    evidence: [],
    sharedTools: [],
    externalPaths: [],
    discard: [],
    keep: [],
    ignoreReferences: [],
    errors: check.errors,
  };
  if (data === null || data === undefined) return rules;
  if (!isObj(data)) {
    check.fail('raíz', 'tiene que ser un objeto');
    return rules;
  }
  check.keys(data, 'raíz', ['version', 'evidence', 'shared_tools', 'external_paths', 'discard', 'keep', 'ignore_references']);
  if (data.version !== undefined && data.version !== 1) check.fail('version', 'la única versión soportada es 1');
  rules.evidence = check.strings(data.evidence, 'evidence');
  rules.sharedTools = check.strings(data.shared_tools, 'shared_tools');
  rules.keep = check.strings(data.keep, 'keep');
  rules.ignoreReferences = check.strings(data.ignore_references, 'ignore_references');
  if (data.external_paths !== undefined) {
    if (!Array.isArray(data.external_paths)) check.fail('external_paths', 'tiene que ser una lista');
    else {
      data.external_paths.forEach((item: unknown, index: number) => {
        const where = `external_paths[${index}]`;
        if (typeof item === 'string') rules.externalPaths.push({ path: item, what: null });
        else if (isObj(item)) {
          check.keys(item, where, ['path', 'what']);
          const itemPath = check.string(item.path, `${where}.path`);
          if (itemPath) rules.externalPaths.push({ path: itemPath, what: check.string(item.what, `${where}.what`, false) });
        } else check.fail(where, 'tiene que ser un texto o un objeto con «path»');
      });
    }
  }
  if (data.discard !== undefined) {
    if (!Array.isArray(data.discard)) check.fail('discard', 'tiene que ser una lista');
    else {
      data.discard.forEach((item: unknown, index: number) => {
        const where = `discard[${index}]`;
        if (!isObj(item)) {
          check.fail(where, 'tiene que ser un objeto con «path»');
          return;
        }
        check.keys(item, where, ['path', 'what', 'regenerate', 'when', 'action']);
        const itemPath = check.string(item.path, `${where}.path`);
        if (!itemPath) return;
        rules.discard.push({
          path: itemPath,
          what: check.string(item.what, `${where}.what`, false),
          regenerate: check.string(item.regenerate, `${where}.regenerate`, false),
          when: check.conditions(item.when, `${where}.when`),
          action: check.oneOf(item.action, `${where}.action`, ['borrar', 'mover'] as const, 'borrar'),
        });
      });
    }
  }
  return rules;
}
