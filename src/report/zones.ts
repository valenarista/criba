// Zonas del sistema que requieren administrador: Criba solo las informa, con la herramienta de
// Windows que corresponde.
import os from 'node:os';
import path from 'node:path';
import { DirFlag } from '../scan/types.ts';
import type { SnapshotRow, Store } from '../store/db.ts';
import { formatBytes } from '../util/format.ts';
import { isSameOrInside } from '../util/paths.ts';

export interface AdminZone {
  name: string;
  paths: string[];
  /** Tamaño medido; null si no se pudo leer sin administrador. */
  size: number | null;
  sizeNote: string;
  tool: string;
  note: string;
}

interface ZoneSpec {
  name: string;
  paths: (systemRoot: string, drive: string) => string[];
  systemFile?: string;
  tool: string;
  note: (ramBytes: number) => string;
}

const ZONES: readonly ZoneSpec[] = [
  {
    name: 'Almacén de componentes (WinSxS)',
    paths: (systemRoot) => [path.join(systemRoot, 'WinSxS')],
    tool: 'Terminal como administrador: «Dism /Online /Cleanup-Image /AnalyzeComponentStore» para ver cuánto se recupera y «Dism /Online /Cleanup-Image /StartComponentCleanup» para limpiar.',
    note: () => 'Comparte enlaces duros con System32: el tamaño que muestra el Explorador exagera lo que se libera.',
  },
  {
    name: 'Puntos de restauración (System Volume Information)',
    paths: (_, drive) => [path.join(drive, 'System Volume Information')],
    tool: 'Protección del sistema (SystemPropertiesProtection.exe) → Configurar → «Uso máximo» o «Eliminar». Para ver el tamaño: «vssadmin list shadowstorage» como administrador.',
    note: () => 'Si el espacio no explicado crece entre fotos, lo más probable es que esté acá.',
  },
  {
    name: 'Archivo de paginación (pagefile.sys)',
    paths: (_, drive) => [path.join(drive, 'pagefile.sys')],
    systemFile: 'pagefile.sys',
    tool: 'sysdm.cpl → Opciones avanzadas → Rendimiento → Configuración → Opciones avanzadas → Memoria virtual.',
    note: (ram) => `Con ${formatBytes(ram)} de RAM conviene dejarlo administrado por el sistema; achicarlo puede cerrar programas por falta de memoria.`,
  },
  {
    name: 'Archivo de hibernación (hiberfil.sys)',
    paths: (_, drive) => [path.join(drive, 'hiberfil.sys')],
    systemFile: 'hiberfil.sys',
    tool: 'Terminal como administrador: «powercfg /h /type reduced» (lo reduce y mantiene el inicio rápido) o «powercfg /h off» (desactiva hibernación e inicio rápido).',
    note: () => 'Es una decisión de uso, no basura: sin hibernación, cerrar la tapa no guarda la sesión.',
  },
  {
    name: 'Restos de actualizaciones de Windows',
    paths: (systemRoot, drive) => [
      path.join(drive, 'Windows.old'),
      path.join(drive, '$Windows.~BT'),
      path.join(drive, '$Windows.~WS'),
      path.join(drive, 'ESD'),
      path.join(drive, '$WinREAgent'),
      path.join(systemRoot, 'SoftwareDistribution', 'Download'),
    ],
    tool: 'Configuración → Sistema → Almacenamiento → Archivos temporales («Limpieza de Windows Update» e «Instalaciones anteriores»), o «cleanmgr» → «Limpiar archivos del sistema».',
    note: () => 'Borrar Windows.old impide volver a la versión anterior de Windows.',
  },
  {
    name: 'Temporales e informes de errores del sistema',
    paths: (systemRoot, drive) => [
      path.join(systemRoot, 'Temp'),
      path.join(drive, 'ProgramData', 'Microsoft', 'Windows', 'WER'),
      path.join(systemRoot, 'LiveKernelReports'),
      path.join(systemRoot, 'MEMORY.DMP'),
    ],
    tool: 'Configuración → Sistema → Almacenamiento → Archivos temporales («Archivos temporales», «Informes de errores»).',
    note: () => 'Parte de estas carpetas no se puede leer sin administrador.',
  },
  {
    name: 'Almacenamiento reservado',
    paths: () => [],
    tool: 'Para consultarlo: «DISM /Online /Get-ReservedStorageState» como administrador.',
    note: () => 'Windows 11 reserva unos 7 GiB para actualizaciones; no se ve como archivos. No conviene desactivarlo.',
  },
];

export function adminZones(store: Store, snapshot: SnapshotRow): AdminZone[] {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const drive = `${snapshot.root.slice(0, 2)}\\`;
  const ram = os.totalmem();
  return ZONES.map((zone) => {
    const paths = zone.paths(systemRoot, drive);
    let size: number | null = null;
    let sizeNote = 'no se puede medir sin administrador';
    if (zone.systemFile) {
      const file = snapshot.system?.systemFiles.find((item) => item.name === zone.systemFile);
      if (file) {
        size = file.size;
        sizeNote = 'tamaño del archivo';
      } else {
        sizeNote = 'no existe o no se pudo leer';
      }
    } else if (paths.length > 0) {
      let total = 0;
      let measured = 0;
      let denied = 0;
      for (const item of paths) {
        if (!isSameOrInside(item, snapshot.root)) continue;
        const row = store.dirStat(snapshot.id, item);
        if (!row) continue;
        measured++;
        total += row.disk;
        if (row.flags & DirFlag.INCOMPLETE) denied++;
      }
      if (measured > 0 && denied > 0 && total === 0) {
        sizeNote = 'sin acceso sin administrador';
      } else if (measured > 0) {
        size = total;
        sizeNote = denied > 0 ? 'parcial: hay partes sin acceso' : 'medido en la foto';
      } else if (paths.some((item) => isSameOrInside(item, snapshot.root))) {
        sizeNote = 'no existe, mide menos de 1 MiB o no se puede leer';
      }
    }
    return { name: zone.name, paths, size, sizeNote, tool: zone.tool, note: zone.note(ram) };
  });
}
