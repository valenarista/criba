// Tablas de texto para la terminal.

export interface Column<T> {
  header: string;
  value: (row: T) => string;
  align?: 'left' | 'right';
  /** Columna que se recorta (por el medio) si no entra en el ancho disponible. */
  flexible?: boolean;
}

export function truncateMiddle(text: string, width: number): string {
  if (text.length <= width) return text;
  if (width <= 1) return '…';
  const head = Math.ceil((width - 1) / 2);
  const tail = Math.floor((width - 1) / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

export function renderTable<T>(rows: readonly T[], columns: readonly Column<T>[], maxWidth = terminalWidth()): string {
  const cells = rows.map((row) => columns.map((column) => column.value(row)));
  const widths = columns.map((column, index) =>
    Math.max(column.header.length, ...cells.map((line) => (line[index] ?? '').length)),
  );
  const gap = 2;
  const indent = 2;
  const total = indent + widths.reduce((sum, width) => sum + width, 0) + gap * (columns.length - 1);
  const flexibleIndex = columns.findIndex((column) => column.flexible);
  if (total > maxWidth && flexibleIndex >= 0) {
    const current = widths[flexibleIndex] ?? 0;
    widths[flexibleIndex] = Math.max(columns[flexibleIndex]?.header.length ?? 10, 20, current - (total - maxWidth));
  }
  const format = (values: readonly string[]): string =>
    ' '.repeat(indent) +
    values
      .map((value, index) => {
        const width = widths[index] ?? 0;
        const column = columns[index];
        const text = column?.flexible ? truncateMiddle(value, width) : value;
        return column?.align === 'right' ? text.padStart(width) : text.padEnd(width);
      })
      .join(' '.repeat(gap))
      .trimEnd();
  const lines = [format(columns.map((column) => column.header))];
  lines.push(' '.repeat(indent) + widths.map((width) => '─'.repeat(width)).join(' '.repeat(gap)));
  for (const line of cells) lines.push(format(line));
  return lines.join('\n');
}

export function terminalWidth(): number {
  return Math.max(80, Math.min(process.stdout.columns ?? 120, 160));
}

/** Pares «etiqueta  valor» alineados. */
export function renderPairs(pairs: ReadonlyArray<readonly [string, string]>): string {
  const width = Math.max(...pairs.map(([label]) => label.length));
  return pairs.map(([label, value]) => `  ${label.padEnd(width)}  ${value}`).join('\n');
}
