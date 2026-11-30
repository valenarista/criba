// Detectores por contenido: reconocen herramientas sin importar el nombre de la carpeta.
// Una carpeta «copia-vieja-build» que adentro tiene un JDK y la caché de Gradle es una herramienta.
import fs from 'node:fs';
import path from 'node:path';

export interface ToolDetection {
  tool: string;
  path: string;
  /** Archivos que lo prueban. */
  proof: string[];
}

interface Signature {
  tool: string;
  /** Todas tienen que existir (relativas a la carpeta). */
  all: string[];
  /** Al menos una tiene que existir, si se indica. */
  any?: string[];
}

const SIGNATURES: readonly Signature[] = [
  { tool: 'JDK de Java', all: ['bin\\java.exe'], any: ['release', 'lib\\modules', 'bin\\javac.exe'] },
  { tool: 'Home de Gradle (cachés y distribuciones)', all: ['caches'], any: ['wrapper\\dists', 'daemon', 'native'] },
  { tool: 'Distribución de Gradle', all: ['bin\\gradle.bat', 'lib'] },
  { tool: 'Android SDK', all: ['platform-tools'], any: ['build-tools', 'platforms', 'emulator'] },
  { tool: 'Emulador de Android (AVD)', all: ['config.ini'], any: ['userdata-qemu.img', 'userdata-qemu.img.qcow2', 'hardware-qemu.ini'] },
  { tool: 'Instalación de Python', all: ['python.exe', 'Lib'] },
  { tool: 'Entorno virtual de Python', all: ['pyvenv.cfg'] },
  { tool: 'Instalación de Node', all: ['node.exe'], any: ['node_modules\\npm', 'npm.cmd'] },
  { tool: 'Repositorio local de Maven', all: ['repository'], any: ['settings.xml', 'repository\\org'] },
  { tool: 'Flutter SDK', all: ['bin\\flutter.bat', 'packages'] },
];

function exists(dir: string, relative: string): boolean {
  try {
    fs.statSync(path.join(dir, relative));
    return true;
  } catch {
    return false;
  }
}

export function detectTool(dir: string): ToolDetection | null {
  for (const signature of SIGNATURES) {
    if (!signature.all.every((item) => exists(dir, item))) continue;
    const anyHit = signature.any?.find((item) => exists(dir, item));
    if (signature.any && !anyHit) continue;
    return { tool: signature.tool, path: dir, proof: [...signature.all, ...(anyHit ? [anyHit] : [])] };
  }
  return null;
}

/**
 * Busca herramientas en `dir` y en las subcarpetas dadas (por ejemplo, las que la foto tiene
 * guardadas hasta cierta profundidad). No baja dentro de una herramienta ya detectada.
 */
export function findTools(dir: string, descendants: readonly string[], limit = 300): ToolDetection[] {
  const found: ToolDetection[] = [];
  const own = detectTool(dir);
  if (own) return [own];
  const sorted = [...descendants].sort((a, b) => a.length - b.length).slice(0, limit);
  for (const candidate of sorted) {
    const lower = candidate.toLowerCase();
    if (found.some((tool) => lower.startsWith(`${tool.path.toLowerCase()}\\`))) continue;
    const detection = detectTool(candidate);
    if (detection) found.push(detection);
  }
  return found;
}
