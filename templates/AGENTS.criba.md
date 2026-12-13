<!-- criba:inicio -->
<!-- Lo mantiene «criba setup codex»: no edites entre estos marcadores; el resto del archivo no se toca. -->
## Liberar espacio en disco (Criba)

Seguí esto cuando pidan liberar espacio, limpiar el disco o qué se puede borrar, y cuando llegue
un mensaje de `criba handoff`.

**Reglas**

1. Nunca borres sin un «sí» del usuario para ese ítem. «Limpiá todo» no alcanza.
2. Lo que no pudiste comprobar se conserva: «conservar» o «dudoso», nunca «borrar».
3. La evidencia (`artifacts/` y `evidence` del `.criba.yml`) no se borra. Como mucho se mueve,
   con aprobación.
4. Si algo está en uso, avisá. No cierres procesos ni sesiones.
5. Nunca uses `robocopy /MIR` para vaciar una carpeta: sigue las junctions y borra el destino.
6. Git solo en modo lectura sobre los repos que revisás: sin `fetch`, `pull`, `stash` ni `reset`.

**Antes de proponer una ruta, comprobá:**

- **Referencias:** la ruta (con `\`, `/` y variables) en scripts y configuración de todos los
  repos y en las variables de entorno, PATH incluido.
- **Herramientas adentro:** JDK, Gradle, SDK de Android, Python, Node, Maven o Flutter.
- **Enlaces:** los de adentro con
  `Get-ChildItem -LiteralPath '<ruta>' -Recurse -Force -Attributes ReparsePoint` (no uses
  `dir /AL /S`, que sigue las junctions), y si alguna junction de otro repo o worktree apunta a
  la ruta.
- **Trabajo activo:** cambios en los últimos 7 días, sesiones de agentes y procesos.
- **Worktrees:** sin cambios, con la rama integrada y sin commits sin push. Se quitan con
  `git worktree remove`.
- **Reglas del proyecto:** el `.criba.yml` de la raíz (`evidence`, `shared_tools`, `keep`,
  `external_paths`, `discard`).

Si Criba está instalada, usá `criba scan`, `criba analyze` y `criba report --open`. Lo de riesgo
medio de cada repo se revisa con su agente mediante `criba handoff`.

**Borrado con Criba instalada:**

- No borres vos. Corré `criba delete --plan`: comprueba todo en el momento sin borrar.
- Pasale al usuario el comando `criba delete <ids>` que muestra, para que lo corra en su
  terminal. Pregunta por cada ítem y desde una sesión de agente se niega.

**Borrado sin Criba, ítem por ítem:**

1. Mostrá la ruta, el tamaño, qué es, cómo se regenera y el comando exacto. Esperá el «sí».
2. Volvé a comprobar todo justo antes.
3. Usá el comando oficial si existe: `npm cache clean --force`, `pnpm store prune`,
   `pip cache purge`, `git worktree remove`…
4. Si no hay, quitá primero los enlaces internos con `cmd /c rmdir "<enlace>"` y después
   `Remove-Item -LiteralPath '<ruta>' -Recurse -Force`. Nunca sin `-Recurse`: pide
   confirmación y la sesión se cuelga.
5. Si falla por un archivo en uso, pará y avisá.
6. Informá el espacio libre real antes y después.

Las zonas que requieren administrador (WinSxS, puntos de restauración, pagefile, hiberfil,
Windows.old) solo se informan, con la herramienta de Windows que corresponde.

**Si llega un mensaje de `criba handoff`:** no borres ni modifiques nada. Hacé las cuatro
comprobaciones y devolvé el bloque `criba-veredicto` completo, con `veredicto` (`borrar`,
`conservar` o `dudoso`), `motivo` y `comprobado` (`"referencias"`, `"trabajo_activo"`,
`"worktrees"`, `"evidencia"`). No cambies `lote`, `repo`, `id` ni `ruta`.
<!-- criba:fin -->
