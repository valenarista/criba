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
| `Remove-Item -Recurse -Force`, `rmdir /s /q`, `del /s` (PowerShell 5.1.26100) | Ninguno siguió la junction; el destino quedó intacto | La skill los admite, pero igual quita antes los enlaces internos |
| `Remove-Item` sin `-Recurse` sobre una junction | Pide confirmación aunque se use `-Confirm:$false` | Un agente queda colgado: la skill lo prohíbe |
| `dir /AL /S` para listar enlaces | **Sigue las junctions** y recorre ciclos hasta el límite de la ruta | La skill usa `Get-ChildItem -Recurse -Attributes ReparsePoint`, que no los sigue |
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
src/setup/            instalación de la skill, el fragmento y la plantilla      (fase 5)
skill/SKILL.md        skill de Claude Code                                      (fase 5)
templates/            fragmento para AGENTS.md y plantilla de .criba.yml        (fase 5)
src/delete/           bloqueos, uso, hashes, ejecución y diario                 (fase 6)
test/                 node:test con árboles sintéticos en carpetas temporales
scripts/demo.ts       disco sintético e informe de ejemplo (npm run demo)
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

## 3. Agrupación por repositorio (`criba analyze`)

- Carpeta `.git` → repo principal; archivo `.git` → worktree (`gitdir` → `.git/worktrees/X` →
  `commondir`) o submódulo (`.git/modules`). Se leen también `.git/worktrees/*/gitdir` para
  encontrar worktrees fuera del área escaneada (por ejemplo, los de Orca).
- Los repos dentro de carpetas de herramientas (AppData, `.cache`, `.claude`, `.codex`,
  `.vscode`, `node_modules`, Program Files…) son «embebidos»: no forman grupo y lo que tienen
  adentro no se propone.
- Referencias: rutas absolutas (`C:\…`, `C:/…`, `%VAR%`, `$env:VAR`, `$HOME`, `~/`) en scripts,
  configuración (JSON, YAML, TOML, Gradle, `.npmrc`, `.env*`, XML) y documentación de cada repo
  y worktree, hasta 6 niveles y 4000 archivos por raíz, sin entrar en `node_modules`, `.git` ni
  salidas de build. Cada una queda como evidencia «archivo:línea». Los archivos que están solo
  en la nube (OneDrive) no se leen, para no descargarlos.
- También cuentan las variables de entorno del usuario y del sistema (registro, sin admin) y
  los archivos de configuración del usuario (`~/.gradle/gradle.properties`, `~/.npmrc`,
  `~/.codex/config.toml`, `~/.claude/settings.json`…).
- **Carpeta externa** de un repo: la carpeta no genérica más alta que contiene una ruta que el
  repo nombra fuera de sus raíces. Genéricas: raíz del disco, perfil, AppData, Documentos,
  OneDrive, Program Files y cualquier carpeta que contenga repos. Si la nombran varios repos, va
  a «Sistema y usuario» como compartida.
- Detectores por contenido (en la carpeta y dos niveles adentro): JDK, home de Gradle,
  distribución de Gradle, Android SDK, AVD, Python, entorno virtual, Node, Maven, Flutter.
- Sesiones de agentes: Claude Code por `~/.claude/projects/<ruta con «-»>`; Codex por
  `session_meta.cwd` en `~/.codex/sessions`. Solo se leen fechas y esa primera línea.
- Las consultas a git usan `--no-optional-locks` para no tomar `index.lock` mientras otras
  sesiones trabajan, y solo refs locales (sin `fetch`). Integración por squash: si los archivos
  que tocó la rama son idénticos en la principal, se marca «probable».
- `WindowsApps` no se puede listar sin admin, pero cada paquete del usuario sí: el escaneo
  recorre las carpetas que informa `Get-AppxPackage`.

## 4. Clasificación y riesgo

- **Alto** (cualquiera, y la acción pasa a «conservar»): lo nombra un script o configuración de
  otro repo, el entorno o la configuración del usuario; es destino de una junction o symlink que
  está afuera; es evidencia o está dentro de ella; contiene una herramienta detectada; actividad
  en los últimos 7 días o sesión de agente reciente; worktree sin integrar, con cambios sin
  commitear o commits sin push.
- **Medio:** regenerable pero caro (Gradle, Maven, Playwright), worktree que parece integrado
  por squash, instaladores en Descargas, `node_modules` sin lockfile, y cualquier cosa que solo
  se menciona en documentación (`.md`, `.txt`, salvo CLAUDE.md y AGENTS.md) o en evidencia.
- **Bajo:** caché o temporal con comando oficial o regenerable trivialmente, sin referencias ni
  actividad.
- Matices: para Temp solo cuentan las referencias a las entradas que se borrarían (la variable
  TEMP apunta a la carpeta, no la protege); una variable que configura una caché con comando
  oficial no impide limpiarla; lo que no cumple la condición de su regla se lista como
  «conservar» solo si mide 100 MiB o más; los candidatos de reglas generales menores de 5 MiB no
  se listan.
- Precedencia: lo que el proyecto protege > lo que el proyecto descarta > reglas generales.
  Cada worktree usa su propio `.criba.yml` si lo tiene; si no, el del repo principal.

### `.criba.yml`

```yaml
version: 1
evidence: [artifacts/**]              # evidencia: nunca «borrar»
shared_tools: [C:/tools/jdk-21]       # herramientas compartidas: siempre «conservar»
external_paths:                       # carpetas externas que le pertenecen
  - { path: C:/miapp-build, what: Salida de Gradle fuera del repo }
discard:                              # qué se descarta y con qué condición
  - path: C:/miapp-build
    regenerate: ./gradlew assembleRelease
    when:
      copy_matches: { source: "C:/miapp-build/**/*.apk", copy: "artifacts/**/*.apk" }
keep: [data/**]                       # conservar siempre
ignore_references: [docs/**]          # archivos cuyas rutas no son usos reales
```

Condiciones de `when` (se combinan con Y): `inactive_days`, `older_than_days`,
`branch_merged`, `copy_matches` (SHA-256 de cada archivo de origen contra las copias). Los
patrones son relativos a la raíz del repo o absolutos, con variables y globs.

## 5. Informe (`criba report`)

- Analiza de nuevo la última foto (o usa `--analysis N`) y guarda dos archivos en
  `%LOCALAPPDATA%\criba\informes\`: `informe-<fecha>-foto<N>.html` y `.md`. `--open` abre el HTML.
- **HTML autocontenido:** CSS y JS en línea, sin fuentes ni scripts externos; modo claro y
  oscuro según el sistema. Filtros por riesgo y acción, búsqueda, columnas ordenables y
  grupos plegables. Lo que se conserva y mide menos de 50 MiB queda oculto hasta pedirlo.
- Arriba: libre ahora, bajo riesgo, riesgo medio y espacio no explicado (con su cambio desde
  la foto anterior).
- Un bloque por repositorio (y «Sistema y usuario» al final) con raíz, agentes detectados,
  `.criba.yml`, worktrees con su estado y carpetas externas. Tabla ordenada por espacio
  recuperable: ruta, tamaño, última modificación, qué es (con el comando oficial), si se
  regenera, riesgo, copia o evidencia y acción sugerida. Los motivos van debajo de la ruta: el
  principal a la vista y el resto desplegable.
- Después: qué creció desde la foto anterior, zonas que requieren administrador (WinSxS,
  puntos de restauración, pagefile, hiberfil, restos de actualizaciones, temporales del
  sistema, almacenamiento reservado) con su tamaño cuando se puede medir y la herramienta de
  Windows, y la cuenta del espacio no explicado.
- **Al final:** total de bajo riesgo y orden propuesto: 1) comandos oficiales de bajo riesgo,
  2) borrar con aprobación ítem por ítem, 3) revisar con el agente de cada repo (riesgo
  medio), 4) lo que se recupera fuera de Criba (Docker, WSL, herramientas de Windows).
- El Markdown tiene el mismo contenido, con el motivo principal como última columna.

## 6. Mensajes para agentes (`criba handoff` y `criba import`)

- `criba handoff` usa el último análisis (o `--analysis N`) y escribe un mensaje por repo en
  `%LOCALAPPDATA%\criba\handoff\<lote>.md`. Por defecto incluye lo que Criba propone borrar o
  mover; `--include-kept` suma lo que conserva desde 50 MiB (por ejemplo, para que el agente
  opine sobre evidencia). `--print` y `--copy` (portapapeles) sirven con un solo repo
  (`--group`). `--list` muestra los lotes y cuántos veredictos volvieron.
- Agente: Claude Code por CLAUDE.md o `~/.claude/projects/<ruta codificada>`; Codex por
  AGENTS.md o sesiones en `~/.codex/sessions` con ese `cwd`. Si hay dos, va al que trabajó más
  recientemente.
- El mensaje explica el contexto (repo, worktrees con su estado, carpetas externas, espacio
  libre, qué comprobó Criba y qué no puede ver), las lecciones de limpiezas anteriores, cada
  candidato con su evidencia y las cuatro comprobaciones: referencias, trabajo activo,
  worktrees y evidencia. Prohíbe borrar o modificar y sugiere solo comandos de lectura.
- La respuesta termina en un bloque que el mensaje ya trae armado con `id` y `ruta`:

  ```criba-veredicto
  { "criba": 1, "lote": "20261129-1959-app-7062", "repo": "C:\\repos\\app",
    "items": [ { "id": "c5f1fbcce", "ruta": "C:\\repos\\app\\dist", "veredicto": "conservar",
                 "motivo": "scripts/deploy.ps1:4 copia dist", "comprobado": ["referencias"] } ] }
  ```

- `criba import <archivo>` (o `--clipboard`, o entrada estándar) busca esos bloques (acepta
  también un bloque ```` ```json ```` con `lote` e `items`), y valida: lote existente, repo,
  ids del lote, ruta idéntica, veredicto `borrar`/`conservar`/`dudoso`, motivo no vacío. Un
  error rechaza el bloque entero. Avisa si faltan comprobaciones, si faltan ítems (quedan
  pendientes) y si el agente contradice a Criba: un «borrar» sobre algo protegido queda
  registrado pero no habilita el borrado; un «conservar» o «dudoso» sobre una propuesta de
  Criba exige una confirmación reforzada en `criba delete`.
- Los ids de candidato son estables para la misma ruta y regla, así un veredicto sigue valiendo
  en análisis posteriores.

## 7. Skill, fragmento y plantilla (`criba setup` y `criba init`)

- **`skill/SKILL.md`**: skill de Claude Code con las reglas, las lecciones, el procedimiento
  (medir, foto, análisis, comprobaciones, propuesta en tabla, borrado ítem por ítem, informe
  final), las comprobaciones por ruta, los niveles de riesgo, los comandos oficiales, las zonas
  que requieren administrador y cómo responder un mensaje de `criba handoff`. Funciona aunque
  Criba no esté instalada: las mismas comprobaciones, a mano y con comandos de solo lectura.
- **Borrado mientras no exista `criba delete`:** la skill deja borrar solo con un «sí» por
  ítem, después de volver a comprobar todo, con el comando oficial si existe o quitando primero
  los enlaces internos (`rmdir` sin `/s`) y después `Remove-Item -Recurse -Force`. Si
  `criba delete` existe, lo usa.
- **`templates/AGENTS.criba.md`**: lo mismo, condensado para Codex u otros agentes, entre
  `<!-- criba:inicio -->` y `<!-- criba:fin -->`. No nombra rutas: en el AGENTS.md de un
  proyecto contarían como usos reales (un test lo verifica).
- **`templates/criba.yml`**: plantilla comentada. Activa solo `version` y `evidence`; los
  demás ejemplos usan rutas ficticias (`C:/ejemplo/…`), porque Criba lee `.criba.yml` también
  como fuente de referencias.
- **`criba setup claude`** instala la skill en `$CLAUDE_CONFIG_DIR/skills/criba` o
  `~/.claude/skills/criba`; si la instalada era distinta, la guarda en `SKILL.md.bak`.
  **`criba setup codex [archivo]`** agrega o actualiza el fragmento entre los marcadores (por
  defecto en `$CODEX_HOME/AGENTS.md` o `~/.codex/AGENTS.md`, que Codex lee en todos los
  proyectos), respetando el resto del archivo y sus finales de línea. **`criba init`** crea el
  `.criba.yml` en la raíz del repo y nunca pisa uno existente. Los tres aceptan `--print`.
- Los tests verifican que la skill y el fragmento solo nombran comandos que existen y los
  nombres de comprobación que acepta `criba import`, y que la plantilla es válida con y sin los
  ejemplos activados.

## 8. Borrado con aprobación (fase 6)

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
