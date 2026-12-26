# AGENTS.md

Guía para los agentes (Claude Code, Codex y otros) que trabajan en este repositorio.
`CLAUDE.md` la importa, así que es la única fuente.

**Canario:** empezá cada respuesta con 🐤. Así se ve que leíste este archivo; si falta, el agente
no lo cargó o lo perdió de contexto.

## El proyecto

Criba es una CLI local para Windows que audita el disco y propone qué se puede borrar sin
romper nada. Escanea en solo lectura, guarda fotos en SQLite, agrupa por repositorio,
clasifica con riesgo y evidencia, genera un informe y prepara mensajes para el agente de cada
repo.

- El diseño aprobado está en [docs/diseño.md](docs/diseño.md) y manda sobre todo lo demás. Si
  un cambio modifica el comportamiento, actualizá el diseño en el mismo commit.
- El trabajo va por fases (ver «Plan por fases» en el diseño). No adelantes funciones de una
  fase posterior sin acordarlo.

## Comandos

```powershell
npm install
npm run check              # typecheck + tests: tiene que pasar antes de cada commit
npm test                   # solo los tests (node:test)
npm run typecheck          # tsc --noEmit
npm run demo -- --open     # disco sintético → informe de ejemplo
npm run demo -- --delete   # disco sintético → sesión de borrado aislada (--plan sin TTY)
node bin/criba.js <cmd>    # la CLI sin «npm link»
```

## Reglas de seguridad

Criba existe porque una limpieza rompió builds. Estas reglas no se negocian:

1. **El disco real es de solo lectura.** Escanear y analizar el disco real está permitido;
   borrar, mover o modificar rutas reales, no, ni siquiera «para probar». Todo lo que borra o
   escribe se prueba sobre árboles sintéticos en carpetas temporales
   ([test/helpers/tree.ts](test/helpers/tree.ts)). Eso incluye `criba delete`: sobre el disco
   real, como mucho `--plan`, que no borra.
2. **El borrado usa `fs.rm`, nunca `robocopy /MIR`:** robocopy sigue las junctions y borra el
   contenido del destino aunque se use `/XJ`. `fs.rm` quita la junction sin tocar el destino.
3. **Git solo lee los repos que analiza:** `--no-optional-locks`, solo refs locales, sin
   `fetch` y sin escribir en `.git`. Otras sesiones pueden estar trabajando en esos repos.
4. **Nada sale de la PC:** sin llamadas de red, sin telemetría y sin dependencias que las hagan.
5. **Puede haber otros agentes trabajando en otros worktrees de este repo.** No uses el stash
   compartido ni toques ramas que no son tuyas.

## Privacidad: el repositorio es público

- Los tests, la documentación, los ejemplos y las capturas usan solo datos sintéticos
  (`C:\Users\ana`, `C:\repos\app`, `C:\demo`). Nunca uses rutas, nombres de repos, usuarios ni
  emails reales de la máquina donde estás corriendo.
- No commitees informes, bases (`*.db`), mensajes de handoff ni ninguna salida de Criba sobre un
  disco real: tienen rutas y nombres de proyectos.
- Las capturas del README se regeneran con `npm run demo` (ver
  [docs/img/](docs/img/)), nunca con un escaneo real.

## Código

- **TypeScript sin build:** Node 22.18+ lo ejecuta directo (type stripping). Solo sintaxis
  borrable (`erasableSyntaxOnly`): sin `enum`, `namespace` ni propiedades en parámetros del
  constructor. Imports con extensión `.ts` y `import type` para los tipos.
- **Dependencias:** la única de ejecución es `yaml`. No agregues otras sin acordarlo, y ninguna
  con binarios nativos. SQLite con `node:sqlite`.
- **Idioma:** identificadores, nombres de archivos y claves técnicas (también las de
  `.criba.yml`) en inglés. Textos para el usuario, mensajes de error, comentarios, docs y
  commits en español rioplatense (voseo: «indicá», «cerrá»).
- **Textos:** plurales con `countOf` y tamaños con `formatBytes` (unidades binarias y coma
  decimal), ambos en [src/util/format.ts](src/util/format.ts).
- **Windows primero:** compará rutas con `pathKey` ([src/util/paths.ts](src/util/paths.ts)),
  que no distingue mayúsculas. Contemplá junctions, enlaces duros, rutas largas y carpetas sin
  permiso.

| Carpeta | Qué hay |
|---|---|
| `bin/` | Lanzador (silencia solo `ExperimentalWarning`) |
| `src/cli.ts`, `src/cli/`, `src/commands/` | Comandos, ayuda y salida de la CLI |
| `src/scan/`, `src/store/`, `src/diff/` | Escaneo, fotos en SQLite y comparación |
| `src/repos/`, `src/system/` | Git, referencias, detectores, sesiones de agentes, entorno |
| `src/rules/`, `src/classify/` | Reglas generales, `.criba.yml` y clasificación |
| `src/report/`, `src/handoff/` | Informe HTML y Markdown, mensajes y veredictos |
| `src/delete/` | Borrado: comprobaciones en el momento, guarda, reservas, procesos, ejecución y diario |
| `src/setup/`, `skill/`, `templates/` | Skill de Claude Code, fragmento para AGENTS.md, plantilla de `.criba.yml` y su instalación |
| `scripts/` | Demo sobre un disco sintético |
| `test/` | Tests con `node:test` y el generador de árboles sintéticos |

## Tests

- Con `node:test`, en `test/*.test.ts`. Los escenarios se arman con `TempTree`, que crea
  junctions, enlaces duros, rutas largas, carpetas sin permiso y repos con worktrees reales, y
  se limpian en `after()`.
- El análisis se aísla del entorno real con las opciones `home`, `env`, `environmentRefs` y
  `userConfigRefs` de `analyzeSnapshot`.
- Cada protección nueva (algo que nunca debe salir como «borrar») lleva su test.
- Si cambian las reglas, los comandos o el formato de los veredictos, actualizá
  `skill/SKILL.md` y `templates/AGENTS.criba.md`. Los tests de `test/setup.test.ts` verifican
  que solo nombren comandos y comprobaciones que existen y que el fragmento no tenga rutas.

## Commits

- Uno por fase o por cambio coherente, con `npm run check` en verde.
- Título en español, sin punto final: «Fase N: …» o «Área: qué cambia». Si hace falta, cuerpo
  con viñetas.
- Sin push ni PR salvo que lo pidan.
