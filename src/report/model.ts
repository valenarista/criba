// Modelo del informe: lo que comparten el HTML y el Markdown.
import { totalFreeable } from '../classify/analyze.ts';
import type { Analysis, Candidate, GroupSummary, Reason } from '../classify/types.ts';
import { compareSnapshots, type DirChange } from '../diff/diff.ts';
import { volumeAccounting, type VolumeAccounting } from '../scan/snapshot.ts';
import type { SnapshotRow, Store } from '../store/db.ts';
import { adminZones, type AdminZone } from './zones.ts';

/** Lo que se conserva y mide menos que esto queda oculto por defecto. */
export const SMALL_KEEP_BYTES = 50 * 1024 ** 2;

export interface ReportGroup {
  summary: GroupSummary;
  candidates: Candidate[];
  recoverable: number;
  lowRisk: number;
}

export interface PlanStep {
  title: string;
  detail: string;
  candidates: Candidate[];
  bytes: number;
}

export interface ReportModel {
  generatedAt: number;
  snapshot: SnapshotRow;
  previous: SnapshotRow | null;
  analysisId: number | null;
  volume: VolumeAccounting | null;
  growth: DirChange[];
  unexplainedDelta: number | null;
  groups: ReportGroup[];
  zones: AdminZone[];
  plan: PlanStep[];
  totals: { lowRisk: number; lowRiskCount: number; medium: number; mediumCount: number; kept: number };
  warnings: string[];
}

export function recoverableOf(candidate: Candidate): number {
  return candidate.action === 'conservar' ? 0 : candidate.freeable;
}

const REASON_PRIORITY: Record<Reason['kind'], number> = { protección: 0, condición: 1, riesgo: 2, info: 3 };

export function sortedReasons(candidate: Candidate): Reason[] {
  return [...candidate.reasons].sort((a, b) => REASON_PRIORITY[a.kind] - REASON_PRIORITY[b.kind]);
}

/** Ordena por espacio recuperable; lo que se conserva va al final, por tamaño. */
export function sortForReport(candidates: readonly Candidate[]): Candidate[] {
  return [...candidates].sort(
    (a, b) =>
      Number(a.action === 'conservar') - Number(b.action === 'conservar') ||
      recoverableOf(b) - recoverableOf(a) ||
      b.disk - a.disk,
  );
}

function buildPlan(candidates: readonly Candidate[]): PlanStep[] {
  const low = candidates.filter((candidate) => candidate.risk === 'bajo' && candidate.action === 'borrar');
  const official = low.filter((candidate) => candidate.command).sort((a, b) => b.freeable - a.freeable);
  const manual = low.filter((candidate) => !candidate.command).sort((a, b) => b.freeable - a.freeable);
  const medium = candidates
    .filter((candidate) => candidate.risk === 'medio' && candidate.action !== 'conservar')
    .sort((a, b) => b.freeable - a.freeable);
  const withNotes = candidates
    .filter((candidate) => candidate.action === 'conservar' && candidate.note && candidate.disk >= 1024 ** 3)
    .sort((a, b) => b.disk - a.disk);
  const steps: PlanStep[] = [
    {
      title: 'Comandos oficiales de bajo riesgo',
      detail: 'Cada herramienta limpia su propia caché sin dejarla inconsistente. Criba los ejecuta con tu confirmación.',
      candidates: official,
      bytes: totalFreeable(official),
    },
    {
      title: 'Borrar con tu aprobación, ítem por ítem (bajo riesgo)',
      detail: 'Se regeneran solos o al volver a compilar o instalar. «criba delete» comprueba uso, bloqueos y junctions antes de cada uno.',
      candidates: manual,
      bytes: totalFreeable(manual),
    },
    {
      title: 'Revisar con el agente de cada repo y decidir (riesgo medio)',
      detail: '«criba handoff» prepara un mensaje para el agente que trabaja en el repo; su veredicto se importa con «criba import».',
      candidates: medium,
      bytes: totalFreeable(medium),
    },
    {
      title: 'Fuera de Criba',
      detail: 'Se recuperan desde la propia herramienta (Docker, WSL, Android Studio) o con herramientas de Windows como administrador.',
      candidates: withNotes,
      bytes: 0,
    },
  ];
  return steps.filter((step) => step.candidates.length > 0 || step.title === 'Fuera de Criba');
}

export function buildReportModel(store: Store, snapshot: SnapshotRow, analysis: Analysis, now = Date.now()): ReportModel {
  const previous = store.previousComplete(snapshot) ?? null;
  const diff = previous ? compareSnapshots(store, previous, snapshot, 100 * 1024 ** 2) : null;
  const groups: ReportGroup[] = analysis.groups.map((summary) => {
    const candidates = sortForReport(analysis.candidates.filter((candidate) => candidate.groupKey === summary.key));
    return {
      summary,
      candidates,
      recoverable: totalFreeable(candidates.filter((candidate) => candidate.action !== 'conservar')),
      lowRisk: totalFreeable(candidates.filter((candidate) => candidate.risk === 'bajo' && candidate.action === 'borrar')),
    };
  });
  const low = analysis.candidates.filter((candidate) => candidate.risk === 'bajo' && candidate.action === 'borrar');
  const medium = analysis.candidates.filter((candidate) => candidate.risk === 'medio' && candidate.action !== 'conservar');
  const kept = analysis.candidates.filter((candidate) => candidate.action === 'conservar');
  return {
    generatedAt: now,
    snapshot,
    previous,
    analysisId: analysis.id,
    volume: volumeAccounting(snapshot),
    growth: diff ? diff.explained.filter((change) => change.own > 0).slice(0, 10) : [],
    unexplainedDelta: diff?.volumeFrom && diff.volumeTo ? diff.volumeTo.unexplained - diff.volumeFrom.unexplained : null,
    groups,
    zones: adminZones(store, snapshot),
    plan: buildPlan(analysis.candidates),
    totals: {
      lowRisk: totalFreeable(low),
      lowRiskCount: low.length,
      medium: totalFreeable(medium),
      mediumCount: medium.length,
      kept: totalFreeable(kept.map((candidate) => ({ ...candidate, freeable: candidate.disk }))),
    },
    warnings: analysis.warnings,
  };
}
