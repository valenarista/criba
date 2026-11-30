// Importación de veredictos: busca los bloques ```criba-veredicto en el texto que respondió el
// agente, los valida contra el lote guardado y devuelve qué se puede registrar.
import type { Candidate } from '../classify/types.ts';
import type { Store, Verdict, VerdictRow } from '../store/db.ts';
import { samePath } from '../util/paths.ts';
import { CHECKS, VERDICT_FENCE, VERDICTS } from './message.ts';

export interface ImportIssue {
  level: 'error' | 'aviso';
  text: string;
}

export interface BlockResult {
  index: number;
  lote: string | null;
  repo: string | null;
  verdicts: VerdictRow[];
  issues: ImportIssue[];
  /** Hubo errores: no se importa nada de este bloque. */
  rejected: boolean;
}

/** Bloques cercados con ```criba-veredicto (o un JSON suelto con «lote» e «items»). */
export function extractVerdictBlocks(text: string): string[] {
  const fenced = [...text.matchAll(new RegExp(`\`\`\`${VERDICT_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\``, 'g'))].map((match) => match[1] ?? '');
  if (fenced.length > 0) return fenced;
  const json = [...text.matchAll(/```(?:json)?[^\n]*\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? '')
    .filter((body) => /"lote"\s*:/.test(body) && /"items"\s*:/.test(body));
  if (json.length > 0) return json;
  const trimmed = text.trim();
  return trimmed.startsWith('{') && /"lote"\s*:/.test(trimmed) ? [trimmed] : [];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateBlock(raw: string, index: number, store: Store, source: string | null, now = Date.now()): BlockResult {
  const issues: ImportIssue[] = [];
  const result: BlockResult = { index, lote: null, repo: null, verdicts: [], issues, rejected: false };
  const error = (text: string): void => {
    issues.push({ level: 'error', text });
  };
  const warn = (text: string): void => {
    issues.push({ level: 'aviso', text });
  };

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (parseError) {
    const message = parseError instanceof Error ? parseError.message : String(parseError);
    error(`No es JSON válido (${message}). Revisá comillas, comas finales y que no haya comentarios.`);
    result.rejected = true;
    return result;
  }
  if (!isObject(data)) {
    error('El bloque tiene que ser un objeto JSON con «lote» e «items».');
    result.rejected = true;
    return result;
  }
  if (data.criba !== undefined && data.criba !== 1) error(`Versión de formato desconocida: ${JSON.stringify(data.criba)} (se espera 1).`);
  if (typeof data.lote !== 'string' || data.lote === '') {
    error('Falta «lote».');
    result.rejected = true;
    return result;
  }
  result.lote = data.lote;
  const handoff = store.getHandoff(data.lote);
  if (!handoff) {
    error(`El lote ${data.lote} no existe en esta base. ¿Lo generó otra PC o se borró la base?`);
    result.rejected = true;
    return result;
  }
  result.repo = handoff.repoRoot;
  if (typeof data.repo === 'string' && handoff.repoRoot && !samePath(data.repo, handoff.repoRoot)) {
    error(`«repo» dice ${data.repo}, pero el lote es de ${handoff.repoRoot}.`);
  }
  if (!Array.isArray(data.items)) {
    error('Falta la lista «items».');
    result.rejected = true;
    return result;
  }

  const expected = new Map(handoff.items.map((item) => [item.id, item]));
  const analysis = store.getAnalysis(handoff.analysisId);
  const candidates = new Map<string, Candidate>((analysis?.candidates ?? []).map((candidate) => [candidate.id, candidate]));
  const seen = new Set<string>();
  data.items.forEach((item: unknown, position: number) => {
    const where = `items[${position}]`;
    if (!isObject(item)) {
      error(`${where}: tiene que ser un objeto.`);
      return;
    }
    const id = typeof item.id === 'string' ? item.id : '';
    const target = expected.get(id);
    if (!target) {
      error(`${where}: el id «${id}» no es de este lote.`);
      return;
    }
    if (seen.has(id)) {
      error(`${where}: el id ${id} está repetido.`);
      return;
    }
    seen.add(id);
    if (typeof item.ruta !== 'string' || !samePath(item.ruta, target.path)) {
      error(`${id}: la ruta no coincide con la del lote (${target.path}).`);
      return;
    }
    const verdict = typeof item.veredicto === 'string' ? item.veredicto.trim().toLowerCase() : '';
    if (verdict === '') {
      error(`${id}: falta el veredicto.`);
      return;
    }
    if (!(VERDICTS as readonly string[]).includes(verdict)) {
      error(`${id}: veredicto inválido «${String(item.veredicto)}» (se espera borrar, conservar o dudoso).`);
      return;
    }
    const reason = typeof item.motivo === 'string' ? item.motivo.trim() : '';
    if (reason === '') {
      error(`${id}: falta el motivo.`);
      return;
    }
    const checks = Array.isArray(item.comprobado) ? item.comprobado.filter((check): check is string => typeof check === 'string') : [];
    const unknown = checks.filter((check) => !(CHECKS as readonly string[]).includes(check));
    if (unknown.length > 0) warn(`${id}: comprobaciones desconocidas: ${unknown.join(', ')}.`);
    const missing = CHECKS.filter((check) => !checks.includes(check));
    if (missing.length > 0) warn(`${id}: no indicó haber comprobado: ${missing.join(', ')}.`);
    const candidate = candidates.get(id);
    if (candidate && verdict === 'borrar' && candidate.action === 'conservar') {
      warn(`${id}: el agente dice borrar, pero Criba lo protege (${candidate.risk}); el veredicto queda registrado y no habilita el borrado.`);
    }
    if (candidate && verdict !== 'borrar' && candidate.action !== 'conservar') {
      warn(`${id}: el agente dice ${verdict}; Criba no lo va a ofrecer para borrar sin una confirmación reforzada.`);
    }
    result.verdicts.push({
      lote: handoff.lote,
      cid: id,
      path: target.path,
      verdict: verdict as Verdict,
      reason,
      checks,
      importedAt: now,
      source,
    });
  });
  for (const item of handoff.items) {
    if (!seen.has(item.id)) warn(`${item.id}: sin veredicto; queda pendiente (${item.path}).`);
  }
  result.rejected = issues.some((issue) => issue.level === 'error');
  if (result.rejected) result.verdicts = [];
  return result;
}

export function importVerdicts(text: string, store: Store, source: string | null, now = Date.now()): BlockResult[] {
  const blocks = extractVerdictBlocks(text);
  const results = blocks.map((raw, index) => validateBlock(raw, index + 1, store, source, now));
  const accepted = results.flatMap((result) => (result.rejected ? [] : result.verdicts));
  if (accepted.length > 0) store.saveVerdicts(accepted);
  return results;
}
