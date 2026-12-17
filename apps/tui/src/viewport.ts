import wrapAnsi from "wrap-ansi";

export function wrapToRows(text: string, width: number): string[] {
  if (text === "") return [];
  const columns = Math.max(width, 1);
  return text
    .split("\n")
    .flatMap((line) =>
      line === ""
        ? [""]
        : wrapAnsi(line, columns, { hard: true, trim: false }).split("\n"),
    );
}

export interface ViewportSlice {
  readonly rows: readonly string[];
  readonly offset: number;
  readonly above: number;
}

export function sliceViewport(
  rows: readonly string[],
  height: number,
  offset: number,
): ViewportSlice {
  const visible = Math.max(height, 0);
  const maxOffset = Math.max(rows.length - visible, 0);
  const clamped = Math.min(Math.max(offset, 0), maxOffset);
  const end = rows.length - clamped;
  const start = Math.max(end - visible, 0);
  return { rows: rows.slice(start, end), offset: clamped, above: start };
}
