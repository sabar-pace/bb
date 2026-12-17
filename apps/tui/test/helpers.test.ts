import { describe, expect, it } from "vitest";
import {
  buildPromptInput,
  composerModeLabel,
  nextComposerMode,
} from "../src/composer.js";
import {
  lastUserMessage,
  planPrinting,
  splitSegments,
} from "../src/segments.js";
import { parseSlashCommand } from "../src/slash-commands.js";
import { formatElapsed, hintLines, todoLines } from "../src/status.js";
import {
  applyCompletion,
  commandOptions,
  filterCommands,
  typeaheadContext,
} from "../src/typeahead.js";
import type { SessionState } from "../src/session.js";
import type { TimelineRow } from "@bb/server-contract";

function row(id: string, kind: "user" | "assistant" | "work"): TimelineRow {
  return (kind === "work"
    ? { id, kind: "work" }
    : {
        id,
        kind: "conversation",
        role: kind,
        initiator: "user",
        text: `${kind} ${id}`,
      }) as unknown as TimelineRow;
}

describe("segments", () => {
  const rows = [
    row("a", "user"),
    row("b", "assistant"),
    row("c", "user"),
    row("d", "work"),
  ];

  it("starts a segment at each user message", () => {
    expect(
      splitSegments(rows).map((segment) => [segment.key, segment.rows.length]),
    ).toEqual([
      ["a", 2],
      ["c", 2],
    ]);
  });

  it("prints settled segments once and keeps the running one live", () => {
    const segments = splitSegments(rows);
    const running = planPrinting({
      segments,
      settled: false,
      printedKeys: new Set(),
    });
    expect(running.print.map((segment) => segment.key)).toEqual(["a"]);
    expect(running.live.map((segment) => segment.key)).toEqual(["c"]);
    const done = planPrinting({
      segments,
      settled: true,
      printedKeys: new Set(["a"]),
    });
    expect(done.print.map((segment) => segment.key)).toEqual(["c"]);
    expect(done.live).toEqual([]);
  });

  it("never prints a segment older than one already printed", () => {
    const segments = splitSegments(rows);
    expect(
      planPrinting({ segments, settled: true, printedKeys: new Set(["c"]) })
        .print,
    ).toEqual([]);
  });

  it("finds the last message the person typed", () => {
    expect(lastUserMessage(rows)).toBe("user c");
    expect(lastUserMessage([row("b", "assistant")])).toBeNull();
  });
});

describe("composer", () => {
  it("cycles modes up to the permission ceiling, then plan", () => {
    const acceptEdits = { kind: "permission", mode: "accept-edits" } as const;
    expect(nextComposerMode(acceptEdits, "full")).toEqual({
      kind: "permission",
      mode: "auto",
    });
    expect(nextComposerMode(acceptEdits, "accept-edits")).toEqual({
      kind: "plan",
    });
    expect(nextComposerMode({ kind: "plan" }, "full")).toEqual(acceptEdits);
    expect(composerModeLabel({ kind: "plan" })).toBe("⏸ plan mode");
  });

  it("adds command and path mentions, shifted past a plan prefix", () => {
    const [input] = buildPromptInput({
      text: "look at @src/a.ts.",
      mode: { kind: "plan" },
      serverCommands: [],
      paths: [{ path: "src/a.ts", entryKind: "file" }],
    });
    expect(input).toMatchObject({ text: "/plan look at @src/a.ts." });
    if (input?.type !== "text") throw new Error("expected text");
    expect(
      input.mentions.map((mention) => [
        mention.start,
        mention.end,
        mention.resource.kind,
      ]),
    ).toEqual([
      [0, 5, "command"],
      [14, 23, "path"],
    ]);
  });

  it("does not add plan to an agent command", () => {
    const [input] = buildPromptInput({
      text: "/review now",
      mode: { kind: "plan" },
      serverCommands: [
        {
          name: "review",
          source: "skill",
          origin: "project",
          description: null,
          argumentHint: null,
          submitOnSelect: true,
        },
      ] as never,
      paths: [],
    });
    expect(input).toMatchObject({
      text: "/review now",
      mentions: [{ start: 0, end: 7 }],
    });
  });
});

describe("typeahead", () => {
  it("opens for a leading / and for @ anywhere", () => {
    expect(typeaheadContext({ text: "/mo", cursor: 3 })).toEqual({
      kind: "command",
      query: "mo",
      start: 0,
      end: 3,
    });
    expect(typeaheadContext({ text: "x /mo", cursor: 5 })).toBeNull();
    expect(typeaheadContext({ text: "//x", cursor: 3 })).toBeNull();
    expect(typeaheadContext({ text: "see @sr", cursor: 7 })).toEqual({
      kind: "path",
      query: "sr",
      start: 4,
      end: 7,
    });
  });

  it("lists local commands first and hides agent commands they shadow", () => {
    const options = commandOptions([
      {
        name: "compact",
        source: "command",
        origin: "builtin",
        description: null,
        argumentHint: null,
        submitOnSelect: true,
      },
      {
        name: "review",
        source: "skill",
        origin: "project",
        description: null,
        argumentHint: null,
        submitOnSelect: false,
      },
    ] as never);
    expect(options.filter((option) => option.name === "compact")).toHaveLength(
      1,
    );
    expect(options.find((option) => option.name === "open")?.runOnSelect).toBe(
      false,
    );
    expect(
      filterCommands(options, "rev", 3).map((option) => option.name),
    ).toEqual(["review"]);
  });

  it("replaces the token and adds a space", () => {
    const editor = { text: "see @sr please", cursor: 7 };
    const context = typeaheadContext(editor);
    if (context === null) throw new Error("expected context");
    expect(applyCompletion(editor, context, "@src/a.ts")).toEqual({
      text: "see @src/a.ts please",
      cursor: 13,
    });
  });
});

describe("slash commands", () => {
  it("lets agent commands through as prompts", () => {
    expect(parseSlashCommand("/review the diff", new Set(["review"]))).toEqual({
      kind: "agent-command",
      name: "review",
    });
    expect(parseSlashCommand("/review", new Set())).toMatchObject({
      kind: "error",
    });
  });
});

describe("status", () => {
  const base = {
    thread: { status: "idle", failedTurn: null },
    contextUsage: { used: 170_000, window: 200_000, compactionOfferAt: null },
    modelFallback: null,
    planActive: false,
    todos: null,
  } as unknown as SessionState;

  it("formats elapsed time", () => {
    expect(formatElapsed(4_200)).toBe("4s");
    expect(formatElapsed(125_000)).toBe("2m 05s");
  });

  it("offers /compact when context is nearly full or the cache expired", () => {
    expect(hintLines(base, 0)).toEqual([
      "Context is 85% full. /compact summarises older turns.",
    ]);
    const expired = {
      ...base,
      contextUsage: { used: 40_000, window: 200_000, compactionOfferAt: 10 },
    };
    expect(hintLines(expired, 5)).toEqual([]);
    expect(hintLines(expired, 20)[0]).toContain("prompt cache has expired");
  });

  it("offers /retry after a failed turn", () => {
    const failed = {
      ...base,
      contextUsage: null,
      thread: { status: "error", failedTurn: { turnRequestId: "r" } },
    };
    expect(hintLines(failed as unknown as SessionState, 0)).toEqual([
      "The last turn failed. /retry runs it again.",
    ]);
  });

  it("hides a finished todo list once the turn ends", () => {
    const todos = { items: [{ id: "1", text: "a", status: "completed" }] };
    expect(todoLines({ ...base, todos } as unknown as SessionState)).toEqual(
      [],
    );
    expect(
      todoLines({
        ...base,
        todos: {
          items: [...todos.items, { id: "2", text: "b", status: "pending" }],
        },
      } as unknown as SessionState),
    ).toEqual(["☒ a", "☐ b"]);
  });
});
