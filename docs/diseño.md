# Criba — diseño del MVP

Herramienta local para auditar el disco y decidir qué se puede borrar sin romper nada.
Nada sale de la PC: ni rutas ni contenidos se envían a servicios externos.

Aprobado el 29/11/2026.

## Lecciones que el diseño respeta

1. Una carpeta con nombre de copia vieja de build tenía el JDK y la caché de Gradle. → Antes de
   proponer una ruta se buscan referencias en scripts y configuración de todos los repos, en las
   variables de entorno y en el PATH, y hay detectores por contenido (JDK, Gradle, Android SDK…).
2. Un node_modules puede ser destino de junctions de otros worktrees. → El escaneo registra
   todas las junctions con su destino; lo que contiene un destino es riesgo alto.
3. Otra sesión de agente puede estar usando o borrando la misma ruta. → Archivo de bloqueo
   compartido, detección de sesiones activas y comprobación de uso antes de borrar.
4. Muchos archivos chicos liberan menos de lo que suman; faltaron 10 GiB sin explicación. →
   Tamaño real en disco por archivo, enlaces duros contados una vez y fuera de «liberable», y
   fotos comparables con el «espacio no explicado» del volumen.
5. `artifacts/` guarda evidencia. → Es evidencia por regla general; nunca sale como «borrar».

## Comprobaciones previas (Windows 11, Node 22.18.0)

| Supuesto | Resultado | Consecuencia |
|---|---|---|
| `lstat().blocks` en Windows | Asignación real: 100 B → 0 B (residente en la MFT); 10.000 B → 12 KiB | Tamaño en disco real, no estimado por clúster |
| `nlink` e `ino` | Disponibles (`ino` exacto con `bigint`) | Enlaces duros (pnpm, WinSxS) contados una vez |
| Junctions | `lstat` las ve como enlace; `readlink` da el destino | Se registran sin seguirlas |
| Rutas de 413 caracteres | `stat` y `fs.rm` funcionan sin configuración | Sin trucos para rutas largas |
| Renombrar carpeta con un archivo abierto | `EPERM` | Sonda de «en uso» sin administrador |
| `node:sqlite` | SQLite 3.50.2 sin flag (aviso experimental) | Sin dependencias nativas |
| `robocopy /MIR` desde carpeta vacía | **Siguió una junction y borró el contenido del destino, incluso con `/XJ`, `/XJD` y `/XJF`** | No es el método principal de borrado |
| `fs.rm` recursivo | Quitó la junction sin tocar el destino | Método principal de borrado |
| `pagefile.sys`, `hiberfil.sys` | `lstat` falla con `EPERM`; `dir /a /-c` da el tamaño sin admin | Tamaños de sistema sin administrador |

## Decisiones

- **Borrado:** `fs.rm` como método principal. `robocopy /MIR` solo como respaldo si `fs.rm`
  falla, y únicamente después de quitar todos los enlaces internos y volver a verificar justo
  antes de ejecutarlo.
- **`.criba.yml`:** claves técnicas en inglés, comentarios en español.
- **Datos:** `%LOCALAPPDATA%\criba\` (`criba.db`, `locks\`, `informes\`, `handoff\`,
  `diario.jsonl`). `CRIBA_HOME` lo cambia (tests).
- **Umbrales por defecto:** en la foto, carpetas ≥ 1 MiB y archivos ≥ 100 MiB; node_modules y
  salidas de build sin cambios en 30 días; Temp con más de 7 días; actividad en los últimos 7
  días sube el riesgo a alto.
- **Dependencias:** en ejecución solo `yaml` (JS puro). En desarrollo `typescript` 5.9 (la 7 trae
  binarios nativos) y `@types/node`.
- **Ejecución:** Node 22.18+ ejecuta TypeScript directo (type stripping); el código usa solo
  sintaxis borrable (`erasableSyntaxOnly`). `tsc --noEmit` revisa tipos. Instalación con
  `npm link`.

## Arquitectura

```
bin/criba.js          lanzador (silencia solo ExperimentalWarning)
src/cli.ts            comandos y textos en español
src/scan/             escaneo, volumen, archivos de sistema, fotos
src/store/            SQLite: rutas internadas, fotos, estadísticas
src/diff/             comparación de fotos y espacio no explicado
src/repos/            git, worktrees, rutas nombradas, entorno, detectores      (fase 2)
src/rules/            reglas generales y .criba.yml                             (fase 2)
src/classify/         candidatos, riesgo, acción y evidencias                   (fase 2)
src/report/           HTML autocontenido y Markdown                             (fase 3)
src/handoff/          mensajes para agentes e importación de veredictos         (fase 4)
src/delete/           bloqueos, uso, hashes, ejecución y diario                 (fase 6)
test/                 node:test con árboles sintéticos en carpetas temporales
```

## 1. Escaneo y fotos

- Recorrido en profundidad con una pila compartida por varios trabajadores; cada carpeta suma
  su total en la de arriba al terminar (post-orden). La memoria depende de la profundidad.
- Solo lectura y sin administrador. No sigue symlinks ni junctions: los registra con su destino.
  Las carpetas con punto de reanálisis que no son enlaces (OneDrive) sí se recorren.
- Por carpeta: tamaño lógico, en disco (`blocks × 512`), liberable (sin enlaces duros),
  archivos, subcarpetas, fecha del archivo más reciente, ruta más larga del subárbol, errores y
  marcadores (`.git`, `package.json`, `pyvenv.cfg`, `gradlew`, `.criba.yml`, lockfiles…).
- Se guardan las carpetas ≥ 1 MiB en disco, las de profundidad ≤ 1 y las que tienen marcadores
  de repo o entorno; las demás quedan sumadas en su padre, así los totales son exactos.
  Además: archivos ≥ 100 MiB, todos los enlaces, todas las raíces git y todos los errores.
- Las rutas se guardan como árbol `(id, padre, nombre)` compartido entre fotos.
- Por foto: total y libre del volumen, archivos de sistema y **espacio no explicado** =
  usado − escaneado − archivos de sistema. Incluye metadatos de NTFS (estables) y lo que
  crece en zonas sin acceso, como los puntos de restauración. Lo útil es cómo cambia entre fotos.
  El volumen se mide al terminar el escaneo; si otro proceso escribe mucho durante el escaneo,
  la cifra tiene ese margen de error.

## 2. Comparación de fotos

`diff` calcula el delta en disco por carpeta y lo «explica»: baja por el árbol y a cada carpeta
le atribuye solo lo que no explican sus subcarpetas con cambios significativos («propio»). Así
no lista C:\, C:\Users y C:\Users\ana con la misma cifra. Una carpeta ausente en la foto
anterior figura como «nueva (o antes < umbral)».

## 3. Agrupación por repositorio (fase 2)

- Carpeta `.git` → repo principal; archivo `.git` → worktree (`gitdir` → `.git/worktrees/X` →
  `commondir`) o submódulo (`.git/modules`). Se leen también `.git/worktrees/*/gitdir` para
  encontrar worktrees fuera del área escaneada (por ejemplo, los de Orca).
- Rutas externas: rutas absolutas (`C:\…`, `C:/…`, `%USERPROFILE%`, `$env:…`, `~`) en
  package.json, setup.json, `.ps1`/`.cmd`/`.bat`/`.sh`, archivos de Gradle, `.npmrc`, `.env*`
  (solo la ruta), CLAUDE.md, AGENTS.md y `.criba.yml`. Cada referencia queda como
  evidencia «archivo:línea».
- Variables de entorno de usuario y PATH: lo que nombran es herramienta compartida.
- Detectores por contenido: JDK, home de Gradle, Android SDK, Python, Node.
- Lo demás va a «Sistema y usuario».
- Las consultas a git usan `--no-optional-locks` para no tomar `index.lock` mientras otras
  sesiones trabajan, y solo refs locales (sin `fetch`).

## 4. Clasificación y riesgo (fase 2)

- **Alto** (cualquiera): referenciado desde otro repo, el entorno o el PATH; contiene el destino
  de una junction; es evidencia; actividad en los últimos 7 días o sesión de agente activa;
  worktree con cambios sin commitear o commits sin push; detector de herramienta.
- **Medio:** regenerable pero caro (cachés de Gradle o Android, entornos virtuales), worktree
  que parece integrado por squash, instaladores en Descargas.
- **Bajo:** caché o temporal con comando oficial o regenerable trivialmente, sin referencias ni
  actividad.
- Precedencia: lo que el proyecto protege > lo que el proyecto descarta > reglas generales.

## 5. Informe (fase 3)

HTML autocontenido (sin recursos externos, ordenable y filtrable) y Markdown, agrupado por repo
y ordenado por espacio recuperable. Incluye cambios desde la última foto, zonas que requieren
administrador con su herramienta de Windows, total de bajo riesgo y orden propuesto.

## 6. Mensajes para agentes (fase 4)

Detección de Claude Code (CLAUDE.md o `~/.claude/projects/<ruta codificada>`) y de Codex
(AGENTS.md o sesiones en `~/.codex/sessions` con ese `cwd`). El mensaje pide una revisión final
sin borrar nada; la respuesta viene en un bloque ```` ```criba-veredicto ```` con JSON que
`criba import` valida (lote, ids, ruta y motivo).

## 7. Borrado con aprobación (fase 6)

Solo interactivo, ítem por ítem, sin opción para saltear la confirmación: re-lectura y
comparación con la foto, enlaces, bloqueos compartidos, procesos y sonda de renombrado,
destinos de junctions, hashes en el momento, diario, comando oficial o `fs.rm`, y espacio libre
real antes y después. Durante el desarrollo solo se prueba sobre carpetas temporales.

## Zonas que requieren administrador (solo se informan)

| Zona | Herramienta |
|---|---|
| WinSxS | `Dism /Online /Cleanup-Image /AnalyzeComponentStore` y `/StartComponentCleanup` |
| Puntos de restauración (System Volume Information) | Protección del sistema; `vssadmin list shadowstorage` |
| pagefile.sys | Configuración avanzada del sistema → Memoria virtual |
| hiberfil.sys | `powercfg /h /type reduced` o `powercfg /h off` |
| Windows.old, $Windows.~BT, $Windows.~WS, ESD, $WinREAgent | Configuración → Almacenamiento → Archivos temporales, o Liberador de espacio |
| SoftwareDistribution\Download | Liberador de espacio → Limpieza de Windows Update |

## Plan por fases

0. Esqueleto, generador de árboles sintéticos y este documento.
1. `scan`, `diff`, `snapshots`, `top`, `errors` y fotos en SQLite.
2. Repos, referencias, detectores, reglas generales, `.criba.yml` y clasificación.
3. Informe HTML y Markdown (`report`).
4. `handoff` e `import`.
5. Skill de Claude Code, fragmento para AGENTS.md y plantilla de `.criba.yml`.
6. `delete` con aprobación.

Fuera del MVP: ejecutar «mover», interfaz de escritorio, detección exacta de squash (requiere
escribir objetos en `.git`).
