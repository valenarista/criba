// Condición «copy_matches»: cada archivo de origen tiene una copia idéntica (SHA-256).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { isCloudOnly } from '../repos/references.ts';
import { countOf } from '../util/format.ts';
import { globFiles } from './patterns.ts';

export interface CopyCheck {
  ok: boolean;
  total: number;
  verified: number;
  missing: string[];
  unverifiable: string[];
  detail: string;
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve())
      .on('error', reject);
  });
  return hash.digest('hex');
}

async function hashable(file: string): Promise<boolean> {
  try {
    const stats = await fsp.lstat(file);
    return stats.isFile() && !isCloudOnly(stats);
  } catch {
    return false;
  }
}

/** `source` y `copy` son patrones absolutos ya resueltos. */
export async function checkCopyMatches(source: string, copy: string): Promise<CopyCheck> {
  const sources = await globFiles(source, 2000);
  const copies = await globFiles(copy, 5000);
  const unverifiable: string[] = [];
  const copyHashes = new Set<string>();
  for (const file of copies) {
    if (await hashable(file)) copyHashes.add(await sha256File(file));
    else unverifiable.push(file);
  }
  const missing: string[] = [];
  let verified = 0;
  for (const file of sources) {
    if (!(await hashable(file))) {
      unverifiable.push(file);
      continue;
    }
    if (copyHashes.has(await sha256File(file))) verified++;
    else missing.push(file);
  }
  const ok = sources.length > 0 && verified === sources.length;
  let detail: string;
  if (sources.length === 0) detail = 'No hay archivos de origen que coincidan con el patrón.';
  else if (ok) detail = `SHA-256 verificado: ${verified} de ${countOf(sources.length, 'archivo', 'archivos')} ${verified === 1 ? 'tiene' : 'tienen'} copia idéntica.`;
  else
    detail = `SHA-256: ${verified} de ${sources.length} con copia idéntica; ${missing.length} sin copia${
      unverifiable.length ? `, ${unverifiable.length} no verificables (solo en la nube o sin acceso)` : ''
    }.`;
  return { ok, total: sources.length, verified, missing, unverifiable, detail };
}
