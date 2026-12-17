import type { TimelineRow } from "@bb/server-contract";

export interface TimelineSegment {
  readonly key: string;
  readonly rows: readonly TimelineRow[];
}

function startsSegment(row: TimelineRow): boolean {
  return row.kind === "conversation" && row.role === "user";
}

export function splitSegments(rows: readonly TimelineRow[]): TimelineSegment[] {
  const segments: { key: string; rows: TimelineRow[] }[] = [];
  for (const row of rows) {
    const current = segments.at(-1);
    if (current === undefined || startsSegment(row)) {
      segments.push({ key: row.id, rows: [row] });
    } else {
      current.rows.push(row);
    }
  }
  return segments;
}

export interface PrintPlan {
  readonly print: readonly TimelineSegment[];
  readonly live: readonly TimelineSegment[];
}

export function planPrinting(args: {
  segments: readonly TimelineSegment[];
  settled: boolean;
  printedKeys: ReadonlySet<string>;
}): PrintPlan {
  const { segments } = args;
  const settledCount = args.settled ? segments.length : segments.length - 1;
  const settledSegments = segments.slice(0, Math.max(settledCount, 0));
  let lastPrinted = -1;
  settledSegments.forEach((segment, index) => {
    if (args.printedKeys.has(segment.key)) lastPrinted = index;
  });
  return {
    print: settledSegments
      .slice(lastPrinted + 1)
      .filter((segment) => !args.printedKeys.has(segment.key)),
    live: segments.slice(Math.max(settledCount, 0)),
  };
}

export function lastUserMessage(rows: readonly TimelineRow[]): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (
      row?.kind === "conversation" &&
      row.role === "user" &&
      row.initiator === "user"
    ) {
      return row.text;
    }
  }
  return null;
}
