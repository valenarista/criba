// Salida de la CLI. Se abstrae para poder capturarla en los tests.

export interface Io {
  out(text: string): void;
  err(text: string): void;
  /** Línea de progreso que se sobrescribe (solo en terminal interactiva). */
  progress(text: string): void;
  /** Cierra la línea de progreso, si había una. */
  endProgress(): void;
}

export function consoleIo(): Io {
  const tty = process.stderr.isTTY === true;
  let lastProgress = 0;
  let open = false;
  return {
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
    progress: (text) => {
      if (tty) {
        const width = Math.max(40, (process.stderr.columns ?? 120) - 1);
        process.stderr.write(`\r\x1b[2K${text.length > width ? `${text.slice(0, width - 1)}…` : text}`);
        open = true;
      } else if (Date.now() - lastProgress >= 15_000) {
        lastProgress = Date.now();
        process.stderr.write(`${text}\n`);
      }
    },
    endProgress: () => {
      if (open) process.stderr.write('\r\x1b[2K');
      open = false;
    },
  };
}

export function memoryIo(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    out: (text) => stdout.push(text),
    err: (text) => stderr.push(text),
    progress: () => {},
    endProgress: () => {},
  };
}
