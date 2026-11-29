# Criba

Auditoría local del disco para decidir qué se puede borrar sin romper nada. Escanea en solo
lectura, guarda fotos del disco en SQLite local y las compara. Nada sale de la PC.

Diseño completo: [docs/diseño.md](docs/diseño.md).

## Requisitos

- Windows 10 u 11.
- Node 22.18 o posterior (ejecuta TypeScript directo, sin compilar).

## Instalación

```powershell
npm install
npm link        # deja disponible el comando «criba»
```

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
```

Cada proyecto puede tener un `.criba.yml` en su raíz que declara qué es evidencia, qué es
herramienta compartida, qué carpetas externas le pertenecen y qué se descarta y con qué
condición. Formato en [docs/diseño.md](docs/diseño.md#cribayml).

Los datos quedan en `%LOCALAPPDATA%\criba\`. La variable `CRIBA_HOME` los cambia de lugar.

## Desarrollo

```powershell
npm test           # tests con node:test sobre árboles sintéticos en carpetas temporales
npm run typecheck  # tsc --noEmit
```

El disco real solo se escanea en modo lectura; los tests usan carpetas temporales con
junctions, enlaces duros, rutas largas y repos git.
