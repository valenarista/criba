# Criba

[![CI](https://github.com/valenarista/criba/actions/workflows/ci.yml/badge.svg)](https://github.com/valenarista/criba/actions/workflows/ci.yml)

**Auditoría local del disco para decidir qué se puede borrar sin romper nada.**

Criba escanea el disco en solo lectura, agrupa lo que encuentra por repositorio y explica, ítem
por ítem, qué se puede borrar, con qué riesgo y por qué. Antes de proponer una ruta busca quién
la usa: scripts y configuración de cada repo, variables de entorno, junctions, worktrees de git,
sesiones de agentes (Claude Code, Codex) y la evidencia que declara cada proyecto. Nada sale de
la PC.

<details>
<summary><strong>English overview</strong> — Local Windows disk audit CLI to free space without breaking builds or git worktrees</summary>

**Criba** is a local-only Windows CLI (Node 22.18+ direct TypeScript execution, `node:sqlite`,
`node:test`, `yaml` as the single runtime dependency) that audits disk usage read-only and
explains, item by item, what can be safely deleted, with what risk, and why.

- **Safety-first analysis:** scans without following symlinks/junctions, measures real on-disk
  allocation, deduplicates hardlinks, inspects git worktrees read-only (`--no-optional-locks`),
  traces path references (`file:line`) across scripts, configs and environment variables, detects
  toolchains by content (JDK, Gradle, Android SDK, Python…), and respects active Claude Code /
  Codex sessions and per-project `.criba.yml` rules.
- **Reports & agent handoff:** generates self-contained HTML and Markdown reports, drafts
  per-repo review prompts (`criba handoff`), validates agent verdicts (`criba import`), and
  installs a Claude Code skill or Codex `AGENTS.md` snippet (`criba setup`).
- **Guarded deletion:** `criba delete` re-verifies every candidate live (links, processes, git,
  SHA-256 copies, cross-session locks) and requires explicit item-by-item confirmation in an
  interactive TTY — never `robocopy /MIR`.
- **Try it safely:** `npm run demo -- --open` builds a synthetic disk in a temp folder, audits it
  isolated from your real environment, opens the sample report, and cleans up. Add `--delete` to
  walk through interactive deletion on the synthetic disk (built outside `AppData`, e.g. `C:\demo`,
  with official commands sandboxed to the demo tree; `--delete --plan` runs non-interactively).

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/informe-oscuro.png">
  <img alt="Informe de Criba: tarjetas con el espacio libre, lo de bajo riesgo y lo de riesgo medio; debajo, un bloque por repositorio con cada ruta, su tamaño, qué es, si se regenera, el riesgo y la acción sugerida. Un JDK que nombra un script, una carpeta de evidencia y un node_modules destino de una junction aparecen como «conservar»." src="docs/img/informe-claro.png">
</picture>

<sub>Informe generado con <code>npm run demo</code> sobre un disco sintético.</sub>

## Por qué

Con el disco casi lleno, la limpieza «obvia» sale cara. Criba nace de cinco errores reales, y
cada uno es hoy una regla con su test:

| Lo que pasó | Lo que hace Criba |
|---|---|
| Una carpeta con nombre de copia vieja de build tenía el JDK y la caché de Gradle de otro proyecto. Borrarla rompió las builds. | Busca referencias en scripts y configuración de todos los repos, en las variables de entorno y en el PATH, y detecta herramientas por contenido (JDK, Gradle, Android SDK, Python…). |
| Un `node_modules` era el destino de junctions de otros worktrees. | Registra cada junction con su destino; lo que es destino de un enlace se conserva. |
| Otra sesión de agente estaba usando la misma ruta. | Detecta sesiones recientes de Claude Code y Codex y la actividad de los últimos días. |
| Muchos archivos chicos liberaron menos de lo que sumaban, y faltaban 10 GiB sin explicación. | Mide el tamaño real en disco, cuenta los enlaces duros una sola vez y calcula el «espacio no explicado» del volumen. |
| `artifacts/` guardaba evidencia que no se regenera. | La evidencia nunca sale como «borrar». |

## Qué hace

- **Fotos del disco en solo lectura y sin administrador.** Tamaño real en disco, enlaces duros
  contados una vez, junctions registradas sin seguirlas y rutas de más de 260 caracteres.
  Guarda cada foto en SQLite y las compara para mostrar qué creció.
- **Agrupación por repositorio.** Repos, worktrees y submódulos, con el estado de git leído sin
  tomar `index.lock` ni hacer `fetch`. Detecta las ramas integradas, también por squash.
- **Referencias con evidencia.** Cada ruta absoluta que aparece en un script, una configuración
  o una variable de entorno queda registrada como `archivo:línea`.
- **Clasificación explicada.** Para cada ítem: riesgo (bajo, medio o alto), acción sugerida
  (borrar, mover o conservar), si se regenera, el comando oficial cuando existe y los motivos.
- **Reglas por proyecto.** Un `.criba.yml` declara la evidencia, las herramientas compartidas,
  las carpetas externas y qué se puede descartar y con qué condición, por ejemplo que cada APK
  tenga una copia idéntica en `artifacts/` (SHA-256).
- **Informe.** Un HTML autocontenido, sin recursos externos, con modo oscuro, filtros y
  búsqueda, y el mismo contenido en Markdown.
- **Revisión con agentes.** `criba handoff` escribe un mensaje para el agente de cada repo con
  los candidatos y su evidencia; `criba import` valida los veredictos que devuelve.
- **Reglas para agentes.** Una skill de Claude Code y un fragmento para AGENTS.md con el mismo
  procedimiento, para que cualquier agente limpie con las mismas precauciones.
- **Borrado con aprobación.** `criba delete` vuelve a comprobar cada ruta justo antes y pregunta
  por cada una. Revisa:
  - enlaces de adentro y de afuera;
  - procesos y sesiones de agentes;
  - estado de git y hashes de las copias;
  - reservas de otras sesiones.

  Usa el comando oficial cuando existe y anota todo en un diario.

## Garantías

- El escaneo y el análisis solo leen: no crean, mueven ni borran nada fuera de
  `%LOCALAPPDATA%\criba\`.
- No hay red ni telemetría. Git consulta solo las refs locales.
- Solo `criba delete` borra.
  - **Cuándo:** con tu «sí» para cada ítem, en una terminal interactiva y sin opción para
    saltear la confirmación.
  - **Qué no toca:** lo de riesgo alto nunca se ofrece.
  - **Cómo:** usa `fs.rm` después de quitar los enlaces internos, nunca `robocopy /MIR`, que
    sigue las junctions y borra el destino aunque se use `/XJ` (lo verificamos al diseñar).
  - **Si algo está en uso:** avisa y sigue con el ítem siguiente; no cierra procesos.

## Requisitos

- Windows 10 u 11.
- Node 22.18 o posterior: ejecuta TypeScript directo, sin compilar. La única dependencia de
  ejecución es [`yaml`](https://www.npmjs.com/package/yaml).

## Instalación

```powershell
git clone https://github.com/valenarista/criba.git
cd criba
npm install
npm link        # deja disponible el comando «criba»
```

## Probalo sin escanear tu disco

```powershell
npm run demo -- --open     # informe de ejemplo en el navegador
npm run demo -- --delete   # sesión interactiva de borrado sobre el disco sintético
```

Arma un disco sintético con las cinco situaciones de arriba, lo escanea, lo analiza sin leer tu
configuración ni tus variables, genera el informe y borra la carpeta al terminar. Con `--delete`
arma la demo fuera de `AppData` (`C:\demo` si está libre) y ejecuta el flujo completo de borrado
aislado del entorno y de los comandos globales reales; `--delete --plan` corre las comprobaciones
sin terminal interactiva ni borrado.

<img alt="Sesión interactiva de npm run demo -- --delete --group repos sobre C:\demo: muestra los 5 ítems protegidos que nunca se ofrecen, borra carpetas de bajo riesgo con «s», saltea una con Enter, exige escribir «node_modules» como confirmación reforzada en un proyecto sin lockfile y termina con el resumen de espacio liberado y la ruta del diario." src="docs/img/delete-demo.gif">

<sub>Sesión interactiva generada con <code>npm run demo -- --delete --group repos</code> sobre el disco sintético en <code>C:\demo</code>.</sub>

## Uso

```powershell
criba scan C:\                 # foto del disco en solo lectura
criba snapshots                # fotos guardadas
criba top C:\Users\ana         # lo más grande dentro de una ruta
criba diff                     # qué cambió entre las dos últimas fotos
criba errors                   # rutas que no se pudieron leer
criba analyze                  # agrupa por repositorio y clasifica qué se puede recuperar
criba report --open            # informe en HTML y Markdown, y lo abre en el navegador
criba handoff                  # un mensaje por repo para que su agente revise los candidatos
criba import respuesta.md      # importa los veredictos del agente (borrar / conservar / dudoso)
criba delete --plan            # comprueba todo en el momento y muestra qué pasaría, sin borrar
criba delete                   # borra con tu aprobación, ítem por ítem
criba delete --diario          # lo último que se borró
criba init                     # crea un .criba.yml comentado en la raíz del repo
criba setup claude             # instala la skill de Claude Code
criba setup codex              # agrega las instrucciones al AGENTS.md global de Codex
```

`criba <comando> --help` muestra las opciones de cada uno. Los datos quedan en
`%LOCALAPPDATA%\criba\`; la variable `CRIBA_HOME` los cambia de lugar.

### `.criba.yml`

Va en la raíz de cada proyecto. Las claves están en inglés y los comentarios pueden ir en
español:

```yaml
version: 1
evidence: [artifacts/**]              # evidencia: nunca «borrar»
shared_tools: [C:/tools/jdk-21]       # herramientas compartidas: siempre «conservar»
discard:                              # qué se descarta y con qué condición
  - path: C:/miapp-build
    regenerate: ./gradlew assembleRelease
    when:
      copy_matches: { source: "C:/miapp-build/**/*.apk", copy: "artifacts/**/*.apk" }
```

`criba init` crea uno a partir de la [plantilla](templates/criba.yml), con todas las claves
explicadas. Formato completo en [docs/diseño.md](docs/diseño.md#cribayml).

### Con agentes (Claude Code, Codex)

Criba trae las mismas reglas para que un agente limpie el disco sin romper nada, aunque Criba
no esté instalada en esa PC:

- **[Skill de Claude Code](skill/SKILL.md)**: `criba setup claude` la instala en
  `~/.claude/skills/criba`. Se activa cuando pedís liberar espacio o qué se puede borrar, y
  cuando llega un mensaje de `criba handoff`.
- **[Fragmento para AGENTS.md](templates/AGENTS.criba.md)**: `criba setup codex` lo agrega a
  `~/.codex/AGENTS.md`, o al AGENTS.md que indiques, entre marcadores que permiten
  actualizarlo sin tocar el resto del archivo.

Con esas reglas, el agente comprueba referencias, enlaces, worktrees, actividad y evidencia
antes de proponer una ruta. Si Criba está instalada, no borra: corre `criba delete --plan` y te
pasa el comando para que lo corras vos (`criba delete` se niega a correr sin una terminal
interactiva). Sin Criba, borra solo con tu «sí» para cada ítem, y nunca usa `robocopy /MIR`
para borrar ni `dir /S` para listar enlaces: los dos siguen las junctions.

## Cómo funciona

```
scan ──► foto (SQLite) ──► analyze ──► report   (HTML y Markdown)
                             │    ├──► handoff  ──► agente del repo ──► import
                             │    └──► delete   (comprueba, pregunta, borra y anota)
          repos, referencias, detectores, reglas y .criba.yml
```

1. **`scan`** recorre el árbol con varios trabajadores sin seguir enlaces y guarda las carpetas
   de 1 MiB o más, los archivos de 100 MiB o más, todos los enlaces, las raíces git y los
   errores. Las carpetas más chicas quedan sumadas en su padre, así que los totales son exactos.
2. **`analyze`** arma los repos y sus worktrees, busca referencias, aplica las reglas generales
   ([src/rules/general.yml](src/rules/general.yml)) y las de cada `.criba.yml`, y asigna a cada
   candidato riesgo, acción y motivos. Lo que protege el proyecto pesa más que lo que descarta,
   y eso pesa más que las reglas generales.
3. **`report`** y **`handoff`** presentan ese análisis a una persona o a un agente.
4. **`delete`** analiza de nuevo y, por cada candidato «borrar», vuelve a medir el subárbol y
   comprueba enlaces, procesos, sesiones, git y hashes. Muestra una ficha y pregunta.
   - **Riesgo medio, un agente en contra u OneDrive:** pide escribir el nombre de la carpeta.
   - **Borrado:** reserva la ruta, la renombra (si algo está abierto adentro, falla y avisa),
     quita los enlaces internos y borra.
   - **Al terminar:** compara el espacio liberado con lo esperado.

El diseño completo, con las decisiones y las comprobaciones previas en Windows, está en
[docs/diseño.md](docs/diseño.md).

## Estado

MVP completo (las 6 fases implementadas):

- [x] Escaneo, fotos y comparación (`scan`, `snapshots`, `top`, `diff`, `errors`)
- [x] Repos, referencias, reglas y clasificación (`analyze`)
- [x] Informe HTML y Markdown (`report`)
- [x] Mensajes para agentes e importación de veredictos (`handoff`, `import`)
- [x] Skill de Claude Code, fragmento para AGENTS.md y plantilla de `.criba.yml` (`setup`, `init`)
- [x] Borrado con aprobación ítem por ítem (`delete`)

El detalle de cada fase y de los ajustes posteriores está en [CHANGELOG.md](CHANGELOG.md).

## Desarrollo

```powershell
npm run check               # tsc --noEmit + tests
npm test                    # node:test sobre árboles sintéticos en carpetas temporales
npm run demo                # informe de ejemplo
npm run demo -- --delete    # sesión interactiva de borrado sobre disco sintético (--plan sin TTY)
```

Los tests arman árboles reales en carpetas temporales: junctions, enlaces duros, rutas de más de
320 caracteres, carpetas sin permiso de lectura y repos con worktrees. El disco real solo se
escanea en modo lectura. Las convenciones del proyecto están en [AGENTS.md](AGENTS.md).

Decisiones técnicas:

- TypeScript ejecutado directo por Node, con `erasableSyntaxOnly`: no hay paso de build.
- `node:sqlite` y `node:test`: sin dependencias nativas ni frameworks de tests.
- `tsc --noEmit` solo revisa los tipos.

## Licencia

[MIT](LICENSE)
