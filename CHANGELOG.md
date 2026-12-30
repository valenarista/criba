# Changelog

Todos los cambios relevantes de Criba quedan registrados en este archivo.
El formato sigue la convención de [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/)
y el versionado sigue [SemVer](https://semver.org/lang/es/).

## [Sin publicar]

### Mejorado

- `criba delete`: registra en el archivo de reserva (`locks\*.lock`) cada entrada de carpeta de
  `Temp` renombrada a `.criba-borrando` (y la quita al completar su borrado), de modo que un corte
  abrupto antes de escribir `diario.jsonl` se recupere con la ruta original de cada entrada y sin
  limpiar la reserva vieja mientras queden restos en disco.
- `criba delete`: cuando falla el listado de procesos (`Win32_Process`), las entradas de `Temp`
  informan específicamente que no se pudieron listar los procesos.
- Tests de robustez en `test/delete.test.ts`: reservas de `Temp` con corte abrupto, confirmación
  reforzada obligatoria en `OneDrive` (incluso en riesgo bajo), falla al listar procesos, symlinks
  de carpeta (`mklink /D`), enlaces sueltos y prueba de punta a punta en una pseudo-TTY real de
  Windows (`ConPTY`, sin nuevas dependencias).

## [0.1.0] — 2026-12-26

Primera versión completa del MVP de Criba: auditoría local del disco para Windows (solo lectura
por defecto, sin red ni telemetría) y borrado con aprobación ítem por ítem.

### Base y escaneo (Fases 0 y 1)

- Esqueleto en TypeScript ejecutado directo por Node 22.18+ (`erasableSyntaxOnly`, sin paso de
  build), SQLite con `node:sqlite`, tests con `node:test` sobre árboles sintéticos (`TempTree`) y
  `yaml` como única dependencia de ejecución.
- Diseño aprobado y comprobaciones en Windows 11 documentadas en [docs/diseño.md](docs/diseño.md).
- `criba scan`: escaneo paralelo en solo lectura sin seguir junctions ni symlinks, con tamaño real
  en disco (`lstat().blocks`), enlaces duros contados una vez, rutas de más de 260 caracteres,
  tamaños de archivos de sistema sin administrador (`pagefile.sys`, `hiberfil.sys`) y cálculo del
  espacio no explicado del volumen.
- Fotos con árbol de rutas internado en `%LOCALAPPDATA%\criba\criba.db` (`CRIBA_HOME` para
  cambiarlo) y comandos de consulta `criba snapshots`, `criba top`, `criba errors` y `criba diff`
  (crecimiento atribuido a la carpeta más profunda que lo explica).

### Repositorios, reglas y clasificación (Fase 2)

- `criba analyze`: agrupación de repositorios principales, worktrees (también externos como los de
  Orca) y submódulos con git en solo lectura (`--no-optional-locks`, solo refs locales, sin
  `fetch`) e integración detectada por ancestro o por squash.
- Rastreo de referencias absolutas (`archivo:línea`) en scripts, configuración, variables de
  entorno y archivos de configuración del usuario, salteando archivos solo en la nube de OneDrive.
- Detección de carpetas externas por repo, herramientas por contenido (JDK, Gradle, Android SDK,
  AVD, Python, Node, Maven, Flutter), sesiones recientes de Claude Code y Codex, y paquetes de
  `WindowsApps` vía `Get-AppxPackage`.
- Reglas generales en [src/rules/general.yml](src/rules/general.yml) y reglas por proyecto en
  `.criba.yml` (`evidence`, `shared_tools`, `external_paths`, `discard` con `copy_matches` por
  SHA-256, `keep`, `ignore_references`).
- Clasificación explicada por ítem (riesgo `bajo`, `medio` o `alto`, acción `borrar`, `mover` o
  `conservar`, regeneración y motivos), protegiendo evidencia, destinos de junctions, herramientas
  referenciadas, actividad reciente y worktrees sin integrar.

### Informe, agentes y configuración (Fases 3, 4 y 5)

- `criba report` (`--open`): informe HTML autocontenido (sin recursos externos, modo claro y
  oscuro, filtros, búsqueda, ordenamiento y motivos desplegables) y su versión en Markdown, con
  crecimiento entre fotos, zonas que requieren administrador y orden propuesto de limpieza.
- `criba handoff` (`--list`, `--print`, `--copy`, `--include-kept`) y `criba import`
  (`--clipboard` o entrada estándar): mensajes por repositorio para Claude Code o Codex con
  bloque `criba-veredicto`, validación estricta del lote y registro de veredictos con ids estables.
- Skill de Claude Code ([skill/SKILL.md](skill/SKILL.md)), fragmento sin rutas para `AGENTS.md`
  ([templates/AGENTS.criba.md](templates/AGENTS.criba.md)) y plantilla comentada de `.criba.yml`
  ([templates/criba.yml](templates/criba.yml)), instalables con `criba setup claude`,
  `criba setup codex` y `criba init` (todos con `--print`).
- Demo sobre disco sintético (`npm run demo -- --open`), capturas del informe en modo claro y
  oscuro, documentación pública en [README.md](README.md) y licencia MIT.

### Borrado con aprobación ítem por ítem (Fase 6)

- `criba delete` (`--plan`, `--diario`, `--group`, `--risk`): re-analiza una foto de menos de
  24 h, excluye siempre lo de riesgo alto y comprueba cada ruta justo antes de preguntar
  (existencia, re-escaneo del subárbol, junctions entrantes, reservas en `locks\`, procesos vía
  `Win32_Process`, sesiones de agentes, estado de git de worktrees, SHA-256 de `copy_matches` y
  guarda final de rutas protegidas).
- Confirmación obligatoria ítem por ítem en terminal interactiva (sin `--yes`), con confirmación
  reforzada (escribir el nombre) para riesgo medio sin veredicto «borrar» del agente, veredictos
  en contra o rutas en OneDrive.
- Ejecución segura mediante comando oficial, `git worktree remove` sin `--force` o renombrado a
  `.criba-borrando`, retiro previo de enlaces internos y `fs.rm` (nunca `robocopy /MIR`);
  recuperación de borrados interrumpidos y registro completo en `diario.jsonl` con espacio liberado
  real frente al esperado.

### Ajustes tras auditoría sobre disco real y calidad de lanzamiento

- **Reglas generales y `DirIndex`:** soporte para comodines parciales por segmento (`*-updater`);
  reglas nuevas para `Partitions\*` y `Crashpad\reports` en apps Electron (sin tocar `IndexedDB`
  ni `Local Storage`), `Antigravity IDE` y `Crashpad` en cachés de editores, `pnpm-cache`,
  `%USERPROFILE%\.pnpm-store` y actualizadores `*-updater` con 30 días sin cambios.
- **Protecciones y mensajes:** título y motivo claros para worktrees en la rama principal;
  worktrees gestionados por Orca (`\orca\workspaces\`) elevados a riesgo medio con confirmación
  reforzada; coherencia en el aviso de enlaces salientes con comando oficial; confirmación
  reforzada de ítems de sistema sin mencionar «agente del repo».
- **Demo de borrado y portfolio:** `npm run demo -- --delete` (con `--plan`, `--risk` y `--group`)
  arma el disco sintético fuera de `AppData` (`C:\demo` si está libre) y ejecuta la sesión de
  borrado aislada del entorno y de los comandos globales reales; se suma el GIF del borrado y un
  resumen desplegable en inglés en [README.md](README.md).
- **CI en GitHub Actions:** workflow [.github/workflows/ci.yml](.github/workflows/ci.yml) en
  `windows-latest` con `actions/checkout@v7`, `actions/setup-node@v7` (Node 22), `npm ci` y
  `npm run check`.

[Sin publicar]: https://github.com/valenarista/criba/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/valenarista/criba/releases/tag/v0.1.0
