// Resultado del análisis: candidatos agrupados por repositorio o «Sistema y usuario».
import type { MergeState, RepoKind } from '../repos/git.ts';
import type { Action, Risk } from '../rules/schema.ts';

export type ReasonKind = 'protección' | 'riesgo' | 'condición' | 'info';

export interface Reason {
  kind: ReasonKind;
  text: string;
}

export type CandidateScope = 'dir' | 'file' | 'old-entries';

export interface Candidate {
  /** Identificador estable para la misma ruta y regla (sirve para los veredictos de los agentes). */
  id: string;
  path: string;
  scope: CandidateScope;
  groupKey: string;
  ruleId: string;
  ruleSource: 'general' | 'proyecto';
  what: string;
  regenerates: string;
  risk: Risk;
  action: Action;
  /** «evidencia», «copia verificada…» o null. */
  copyOrEvidence: string | null;
  reasons: Reason[];
  disk: number;
  freeable: number;
  files: number;
  newestMtime: number | null;
  maxPathLength: number;
  command: string | null;
  shell: 'cmd' | 'powershell';
  note: string | null;
  processes: string[];
  /** Para «old-entries»: las entradas concretas que se borrarían. */
  entries?: string[];
  /** Si la actividad reciente protege la ruta (falso en cachés). Sin el dato, criba delete asume que sí. */
  activityMatters?: boolean;
  /** Patrones absolutos de «copy_matches», para volver a verificar los hashes antes de borrar. */
  copyMatches?: { source: string; copy: string };
}

export interface GroupMember {
  root: string;
  kind: RepoKind;
  branch: string | null;
  merged: MergeState | null;
  dirtyFiles: number | null;
  unpushed: number | null;
  lastCommitAt: number | null;
  outsideScan: boolean;
  missing: boolean;
  gitErrors: string[];
}

export interface ExternalPath {
  path: string;
  what: string | null;
  references: Array<{ source: string; line: number | null; excerpt: string }>;
}

export interface GroupSummary {
  key: string;
  kind: 'repo' | 'sistema';
  title: string;
  root: string | null;
  members: GroupMember[];
  agents: {
    claude: boolean;
    codex: boolean;
    claudeLastActivity: number | null;
    codexLastActivity: number | null;
    evidence: string[];
  };
  rulesFile: string | null;
  rulesErrors: string[];
  externalPaths: ExternalPath[];
}

export interface AnalysisStats {
  references: number;
  filesRead: number;
  skippedCloud: number;
  repos: number;
  durationMs: number;
}

export interface Analysis {
  id: number | null;
  snapshotId: number;
  root: string;
  createdAt: number;
  groups: GroupSummary[];
  candidates: Candidate[];
  warnings: string[];
  stats: AnalysisStats;
}

export const SYSTEM_GROUP = 'sistema';
