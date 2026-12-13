---
name: criba
description: Liberar espacio en disco en Windows sin romper nada. Usala cuando pidan liberar espacio, limpiar el disco, borrar cachés, node_modules, salidas de build, worktrees o temporales, cuando pregunten qué se puede borrar o por qué se llenó el disco (también en inglés, "free up disk space", "clean up disk"), y cuando llegue un mensaje de «criba handoff» con un bloque criba-veredicto. Antes de proponer una ruta revisa referencias, junctions, worktrees, sesiones de agentes y evidencia; nunca borra sin confirmación ítem por ítem.
---

# Criba: liberar espacio sin romper nada

El objetivo no es borrar mucho, sino que nada se rompa. Cada regla viene de una limpieza que
salió mal. Si Criba está instalada (`criba --help` responde), usala para los datos; si no,
hacé las mismas comprobaciones a mano con comandos de solo lectura.

## Reglas

1. **Nunca borres sin un «sí» del usuario para ese ítem.** «Limpiá todo» no alcanza: listá los
   ítems y pedí confirmación uno por uno.
2. **Lo que no pudiste comprobar se conserva.** La acción es «conservar» o «dudoso», nunca
   «borrar».
3. **La evidencia no se borra:** `artifacts/` y lo que el `.criba.yml` del proyecto declare en
   `evidence`. Como mucho se mueve a otro disco, con aprobación.
4. **Si algo está en uso, avisá.** No cierres procesos, sesiones ni editores.
5. **Nunca uses `robocopy /MIR` para vaciar una carpeta:** sigue las junctions y borra el
   contenido del destino, aunque se use `/XJ`.
6. **Git solo en modo lectura** sobre los repos que revisás: sin `fetch`, `pull`, `stash` ni
   `reset`. Otras sesiones pueden estar trabajando ahí.
7. **Nada sale de la PC:** no subas rutas ni listados a servicios externos.

## Lecciones

| Qué pasó | Qué se comprueba |
|---|---|
| Una carpeta con nombre de copia vieja de build tenía el JDK y la caché de Gradle de otro proyecto. Se borró y se rompieron las builds. | Referencias a la ruta en scripts y configuración de todos los repos, en variables de entorno y en el PATH, y herramientas adentro. |
| Un `node_modules` era el destino de junctions de otros worktrees. | Enlaces que apuntan a la ruta desde afuera. |
| Otra sesión de agente estaba usando o borrando la misma ruta. | Actividad reciente, sesiones de agentes y procesos. |
| Muchos archivos chicos liberaron menos de lo que sumaban. | Tamaño real en disco, con los enlaces duros contados una sola vez. |
| `artifacts/` guardaba evidencia que no se regenera (APK, hashes, logs). | Evidencia del proyecto. |

## Procedimiento

1. **Medí el espacio libre real** antes de empezar: `Get-PSDrive C | Select-Object Used, Free`.
2. **Juntá los datos.** Con Criba:
   - `criba scan C:\`: foto del disco en solo lectura (tarda unos minutos).
   - `criba diff`: qué creció desde la foto anterior, si la hay.
   - `criba analyze` y `criba report --open`: candidatos agrupados por repositorio, con riesgo,
     acción y motivos.

   Sin Criba, buscá las carpetas más grandes del área que te pidieron y aplicá a cada una las
   comprobaciones de abajo.
3. **Comprobá cada candidato** (sección siguiente). Lo de riesgo medio de un repo lo revisa el
   agente que trabaja en ese repo: `criba handoff --group <repo>` arma el mensaje y
   `criba import` trae los veredictos.
4. **Presentá la propuesta en una tabla:** ruta, tamaño, qué es, si se regenera, riesgo, copia
   o evidencia y acción sugerida (borrar / mover / conservar). Ordenala por espacio recuperable
   y cerrá con el total de bajo riesgo.
5. **Borrá ítem por ítem**, solo lo aprobado (sección «Borrado»). Con Criba lo borra el
   usuario con `criba delete`; vos corrés `criba delete --plan`.
6. **Informá** el espacio libre real después, qué se borró y qué no, y por qué.

## Comprobaciones antes de proponer una ruta

1. **Referencias.** Buscá la ruta en los scripts y la configuración de todos los repos
   (`package.json`, `setup.json`, `.ps1`, `.cmd`, `.sh`, Gradle, `.npmrc`, `.env*`, CLAUDE.md,
   AGENTS.md), sin entrar en `node_modules` ni `.git`. Probá con `\` y `/`, y también con
   variables (`%USERPROFILE%`, `$env:LOCALAPPDATA`, `~`). Revisá las variables de entorno:
   `[Environment]::GetEnvironmentVariables('User')` y `('Machine')`, PATH incluido. Una
   mención solo en documentación sube el riesgo a medio; en código o configuración, a alto.
2. **Herramientas adentro.** Un JDK (`release` con `JAVA_VERSION`, `bin\java.exe`), Gradle
   (`caches`, `wrapper\dists`), el SDK de Android (`platform-tools`), Python (`python.exe`,
   `pyvenv.cfg`), Node, Maven o Flutter, en la carpeta o dos niveles adentro. Si hay una, se
   conserva salvo que demuestres que nadie la usa.
3. **Enlaces.**
   - Adentro: `Get-ChildItem -LiteralPath '<ruta>' -Recurse -Force -Attributes ReparsePoint | Select-Object FullName, Target`
     (no sigue los enlaces). **No uses `dir /AL /S`:** sigue las junctions, entra en ciclos y
     lista como internos enlaces que están en el destino.
   - Desde afuera: ¿alguna junction o symlink de otro repo o worktree apunta a esta ruta o a
     algo adentro? Criba registra todos los enlaces del escaneo. A mano, buscá con el mismo
     comando en las carpetas de repos y worktrees y compará cada `Target`. Si algo apunta
     adentro, la ruta se conserva.
4. **Trabajo activo.** Archivos modificados en los últimos 7 días; sesiones recientes de Claude
   Code (`~/.claude/projects/<ruta con «-» en vez de «:» y «\»>`) o de Codex
   (`~/.codex/sessions`, con ese `cwd`); procesos que la usan:
   `Get-Process | Where-Object Path -like '<ruta>*'`. Cualquiera de estas cosas sube el riesgo a alto.
5. **Worktrees.** `git -C <repo> worktree list --porcelain`. Un worktree se puede quitar solo si
   `git -C <worktree> --no-optional-locks status --porcelain` no muestra nada, su rama está
   integrada (`git -C <repo> log <principal>..<rama> --oneline` vacío) y no tiene commits sin
   push. Si se integró por squash, el riesgo es medio y lo confirma el agente del repo.
6. **Reglas del proyecto.** Leé el `.criba.yml` de la raíz del repo, si existe: `evidence`,
   `shared_tools` y `keep` se conservan; `external_paths` son carpetas de afuera que le
   pertenecen; `discard` dice qué se puede descartar y con qué condición. Por ejemplo,
   `copy_matches` exige que cada archivo de origen tenga una copia idéntica: verificalo con
   `Get-FileHash -Algorithm SHA256`. Si el proyecto no tiene `.criba.yml` y encontraste
   evidencia, herramientas compartidas o carpetas externas, proponé crearlo con `criba init`.
   No lo crees sin preguntar.
7. **Tamaño real.** Lo que se libera es el tamaño en disco sin los enlaces duros (pnpm, WinSxS).
   Criba lo calcula; a mano, no sumes los tamaños lógicos de muchos archivos chicos.

## Riesgo y acción

- **Alto → conservar:**
  - Lo nombra un script o una configuración, el entorno o la configuración del usuario.
  - Es destino de un enlace.
  - Es evidencia o tiene una herramienta adentro.
  - Tuvo actividad o una sesión de agente en los últimos 7 días.
  - Es un worktree con trabajo sin integrar, cambios sin commitear o commits sin push.
- **Medio → revisar con el agente del repo:**
  - Se regenera pero es caro (Gradle, Maven, Playwright).
  - Es un worktree integrado por squash, un instalador en Descargas o un `node_modules` sin
    lockfile.
  - Solo lo menciona la documentación.
- **Bajo → borrar:** cachés y temporales con comando oficial o que se regeneran sin esfuerzo,
  sin referencias ni actividad.

## Borrado

**Si Criba está instalada, no borres vos.** Corré `criba delete --plan`:

- Vuelve a analizar y comprueba cada ítem en el momento (enlaces, procesos, sesiones, git,
  hashes y reservas de otras sesiones).
- No borra nada y termina con el comando `criba delete <ids>`.

Mostrale el resultado al usuario y pasale ese comando para que lo corra en su terminal.
`criba delete` pregunta por cada ítem, solo corre en una terminal interactiva (desde una sesión
de agente se niega), anota todo en un diario (`criba delete --diario`) y ofrece terminar lo que
haya quedado a medio borrar. Si la foto tiene más de 24 h, pide `criba scan` antes.

Si Criba no está instalada, para cada ítem aprobado:

1. **Mostrá** la ruta, el tamaño, qué es, cómo se regenera y el comando exacto que vas a correr.
   Esperá el «sí» para ese ítem.
2. **Volvé a comprobar justo antes:** que exista y mida lo mismo, los enlaces de adentro y de
   afuera, los procesos y, si es un worktree, su estado.
3. **Usá el comando oficial si existe:**

   | Qué | Comando |
   |---|---|
   | Caché de npm | `npm cache clean --force` |
   | Almacén de pnpm | `pnpm store prune` |
   | Caché de Yarn | `yarn cache clean` |
   | Caché de Bun | `bun pm cache rm` |
   | Caché de pip | `pip cache purge` |
   | Caché de uv | `uv cache clean` |
   | Navegadores de Playwright | `npx playwright uninstall --all` |
   | Worktree integrado | `git worktree remove "<ruta>"` (nunca borres la carpeta a mano) |
   | Papelera | `Clear-RecycleBin -DriveLetter C -Force` |
   | Docker | `docker system df` y después `docker system prune` (muestra qué borra) |

   Antes de tocar la caché de Gradle, cerrá Android Studio y corré `gradle --stop` (o
   `gradlew --stop`).
4. **Sin comando oficial:**
   - Quitá primero cada enlace interno con `cmd /c rmdir "<enlace>"`. Sin `/s`, borra solo el
     enlace.
   - Después borrá la carpeta con `Remove-Item -LiteralPath '<ruta>' -Recurse -Force`.
   - Nunca corras `Remove-Item` sin `-Recurse` sobre una carpeta o una junction: pide
     confirmación y la sesión queda colgada.
5. **Si falla por un archivo en uso** (`EBUSY`, `EPERM`, «being used by another process»),
   pará, decí qué proceso lo usa si lo podés ver y seguí con el siguiente ítem.
6. **Anotá** la ruta, el tamaño y la fecha de cada cosa borrada, y el espacio libre real al
   terminar.

En Windows 11 con PowerShell 5.1, `Remove-Item -Recurse`, `rmdir /s /q`, `del /s` y `fs.rm`
de Node quitan la junction sin tocar el destino; `robocopy /MIR` lo borra. Quitar antes los
enlaces internos protege también con otras herramientas y versiones.

## Zonas que requieren administrador: solo informar

| Zona | Herramienta de Windows |
|---|---|
| WinSxS | `Dism /Online /Cleanup-Image /AnalyzeComponentStore` y `/StartComponentCleanup` |
| Puntos de restauración | Protección del sistema; `vssadmin list shadowstorage` |
| `pagefile.sys` | Configuración avanzada del sistema → Memoria virtual |
| `hiberfil.sys` | `powercfg /h /type reduced` o `powercfg /h off` |
| `Windows.old`, `$Windows.~BT`, `$Windows.~WS` | Configuración → Almacenamiento → Archivos temporales |
| `SoftwareDistribution\Download` | Liberador de espacio → Limpieza de Windows Update |
| Discos virtuales de Docker y WSL | Limpiar adentro, `wsl --shutdown` y compactar el `.vhdx` |

## Si llega un mensaje de `criba handoff`

El mensaje trae los candidatos de tu repo, lo que Criba ya comprobó y un bloque
`criba-veredicto` para completar.

- **No borres ni modifiques nada.** Usá solo comandos de lectura.
- **Para cada ítem, hacé las cuatro comprobaciones** con lo que sabés del proyecto:
  referencias, trabajo activo, worktrees y evidencia.
- **Completá** `veredicto` (`borrar`, `conservar` o `dudoso`), un `motivo` concreto (con
  `archivo:línea` si hay una referencia) y `comprobado` con las comprobaciones que hiciste:
  `"referencias"`, `"trabajo_activo"`, `"worktrees"`, `"evidencia"`.
- **Devolvé el bloque completo** sin cambiar `lote`, `repo`, `id` ni `ruta`. El usuario lo
  importa con `criba import`.
