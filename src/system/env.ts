// Variables de entorno (proceso, usuario y sistema) y expansión de rutas con variables.
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface EnvVariable {
  name: string;
  value: string;
  scope: 'proceso' | 'usuario' | 'sistema';
}

/** Expande %VAR%, $env:VAR, ${env:VAR}, $HOME, ${HOME} y ~ al principio. Devuelve null si falta alguna. */
export function expandEnv(input: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const lookup = (name: string): string | undefined => {
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    return key ? env[key] : name.toLowerCase() === 'home' ? os.homedir() : undefined;
  };
  let missing = false;
  let result = input.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (_, name: string) => lookup(name) ?? ((missing = true), ''));
  result = result.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, a?: string, b?: string) => {
    return lookup((a ?? b) as string) ?? ((missing = true), '');
  });
  result = result.replace(/\$\{(HOME|USERPROFILE)\}|\$(HOME|USERPROFILE)\b/g, (_, a?: string, b?: string) => {
    return lookup((a ?? b) as string) ?? ((missing = true), '');
  });
  if (/^~(?=[\\/]|$)/.test(result)) result = os.homedir() + result.slice(1);
  return missing ? null : result;
}

/** Lee «reg query» (REG_SZ y REG_EXPAND_SZ) sin administrador. */
export function parseRegQuery(output: string): Array<{ name: string; value: string }> {
  const values: Array<{ name: string; value: string }> = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s{4}(\S(?:.*?\S)?)\s{4}REG_(?:EXPAND_)?SZ\s{4}(.*)$/.exec(line);
    if (match?.[1] && match[2] !== undefined) values.push({ name: match[1], value: match[2].trim() });
  }
  return values;
}

async function regValues(key: string): Promise<Array<{ name: string; value: string }>> {
  try {
    const { stdout } = await execFileAsync('reg.exe', ['query', key], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    return parseRegQuery(stdout);
  } catch {
    return [];
  }
}

/** Variables del usuario y del sistema tal como están guardadas ahora (no solo las heredadas por este proceso). */
export async function environmentVariables(): Promise<EnvVariable[]> {
  const [user, system] = await Promise.all([
    regValues('HKCU\\Environment'),
    regValues('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
  ]);
  const variables: EnvVariable[] = [];
  for (const { name, value } of user) variables.push({ name, value: expandEnv(value) ?? value, scope: 'usuario' });
  for (const { name, value } of system) variables.push({ name, value: expandEnv(value) ?? value, scope: 'sistema' });
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) variables.push({ name, value, scope: 'proceso' });
  }
  return variables;
}

/** Rutas absolutas que aparecen en el valor de una variable (PATH y similares se separan por «;»). */
export function pathsInValue(value: string): string[] {
  return value
    .split(';')
    .map((part) => part.trim().replace(/^"|"$/g, ''))
    .filter((part) => /^[A-Za-z]:[\\/]/.test(part));
}
