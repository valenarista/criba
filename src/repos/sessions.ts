// Sesiones de agentes en esta PC: Claude Code (~/.claude/projects) y Codex (~/.codex/sessions).
// Solo se leen fechas de modificación y, en Codex, la primera línea (session_meta.cwd).
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isSameOrInside, normalizePath } from '../util/paths.ts';

export type AgentName = 'claude' | 'codex';

export interface AgentActivity {
  agent: AgentName;
  /** Carpeta de trabajo de la sesión. Para Claude Code, la ruta codificada (con «-»). */
  cwd: string;
  lastActivity: number;
  source: string;
}

/** Claude Code reemplaza todo lo que no es letra o número por «-». */
export function encodeClaudeProject(root: string): string {
  return normalizePath(root).replace(/[^A-Za-z0-9]/g, '-');
}

async function newestMtime(dir: string, filter: (name: string) => boolean): Promise<number> {
  let newest = 0;
  try {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !filter(entry.name)) continue;
      const stats = await fsp.stat(path.join(dir, entry.name));
      if (stats.mtimeMs > newest) newest = stats.mtimeMs;
    }
  } catch {
    // sin acceso o inexistente
  }
  return newest;
}

export async function claudeActivity(home = os.homedir()): Promise<AgentActivity[]> {
  const projects = path.join(home, '.claude', 'projects');
  const result: AgentActivity[] = [];
  let entries;
  try {
    entries = await fsp.readdir(projects, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(projects, entry.name);
    const lastActivity = await newestMtime(dir, (name) => name.endsWith('.jsonl'));
    result.push({ agent: 'claude', cwd: entry.name, lastActivity, source: dir });
  }
  return result;
}

async function readFirstLine(file: string): Promise<string> {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const end = text.indexOf('\n');
    return end >= 0 ? text.slice(0, end) : text;
  } finally {
    await handle.close();
  }
}

/** Sesiones de Codex modificadas desde `sinceMs` (por defecto, últimos 90 días). */
export async function codexActivity(home = os.homedir(), sinceMs = Date.now() - 90 * 86_400_000): Promise<AgentActivity[]> {
  const root = path.join(home, '.codex', 'sessions');
  const result: AgentActivity[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 4) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const stats = await fsp.stat(full).catch(() => null);
        if (!stats || stats.mtimeMs < sinceMs) continue;
        try {
          const meta = JSON.parse(await readFirstLine(full)) as { type?: string; payload?: { cwd?: unknown } };
          if (meta.type === 'session_meta' && typeof meta.payload?.cwd === 'string') {
            result.push({ agent: 'codex', cwd: normalizePath(meta.payload.cwd), lastActivity: stats.mtimeMs, source: full });
          }
        } catch {
          // primera línea ilegible: se ignora
        }
      }
    }
  };
  await walk(root, 0);
  return result;
}

export interface RepoAgentInfo {
  claude: { lastActivity: number; source: string } | null;
  codex: { lastActivity: number; sessions: number } | null;
}

/** Actividad de agentes en una carpeta (incluye sesiones abiertas en subcarpetas). */
export function agentInfoFor(root: string, activity: readonly AgentActivity[]): RepoAgentInfo {
  const encoded = encodeClaudeProject(root).toLowerCase();
  let claude: RepoAgentInfo['claude'] = null;
  let codexLast = 0;
  let codexSessions = 0;
  for (const item of activity) {
    if (item.agent === 'claude') {
      const name = item.cwd.toLowerCase();
      if ((name === encoded || name.startsWith(`${encoded}-`)) && item.lastActivity > (claude?.lastActivity ?? -1)) {
        claude = { lastActivity: item.lastActivity, source: item.source };
      }
    } else if (isSameOrInside(item.cwd, root)) {
      codexSessions++;
      codexLast = Math.max(codexLast, item.lastActivity);
    }
  }
  return { claude, codex: codexSessions > 0 ? { lastActivity: codexLast, sessions: codexSessions } : null };
}
