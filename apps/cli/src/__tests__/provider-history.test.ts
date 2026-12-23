import { describe, expect, it } from "vitest";
import {
  codexHistory,
  grokHistory,
  limitHistory,
  readClaudeHistory,
} from "../provider-history.js";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");

async function* jsonLines(records: object[]): AsyncGenerator<string> {
  for (const record of records) yield JSON.stringify(record);
}

function claude(second: number, record: object): object {
  return { timestamp: new Date(T0 + second * 1000).toISOString(), ...record };
}

describe("provider history", () => {
  it("reads what the user and Claude said, and leaves out injected messages", async () => {
    const turns = await readClaudeHistory(
      jsonLines([
        claude(0, {
          type: "user",
          origin: { kind: "human" },
          message: {
            content: "<system-reminder>hidden</system-reminder>\nfix the build",
          },
        }),
        claude(1, {
          type: "assistant",
          message: {
            content: [
              { type: "thinking", thinking: "hidden" },
              { type: "text", text: "Running it." },
              {
                type: "tool_use",
                id: "t1",
                name: "Bash",
                input: { command: "make" },
              },
              {
                type: "tool_use",
                id: "t2",
                name: "Read",
                input: { file_path: "/a.ts" },
              },
            ],
          },
        }),
        claude(2, {
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "t1", is_error: true },
            ],
          },
        }),
        claude(3, {
          type: "attachment",
          attachment: {
            type: "queued_command",
            commandMode: "prompt",
            prompt: "also lint",
          },
        }),
        claude(4, { type: "system", subtype: "compact_boundary" }),
        claude(4, {
          type: "user",
          isCompactSummary: true,
          message: { content: "This session is being continued" },
        }),
        claude(5, {
          type: "assistant",
          isSidechain: true,
          message: { content: [{ type: "text", text: "subagent" }] },
        }),
        claude(6, {
          type: "assistant",
          message: { content: [{ type: "text", text: "Done." }] },
        }),
        claude(7, {
          type: "user",
          origin: { kind: "task-notification" },
          message: { content: "<task-notification>x</task-notification>" },
        }),
        claude(8, {
          type: "assistant",
          message: { content: [{ type: "text", text: "Task finished." }] },
        }),
        claude(9, {
          type: "user",
          message: { content: "<bash-input> ls</bash-input>" },
        }),
        claude(9, {
          type: "user",
          message: { content: "<bash-stdout>a.ts</bash-stdout>" },
        }),
        claude(10, {
          type: "user",
          message: {
            content: [{ type: "text", text: "[Request interrupted by user]" }],
          },
        }),
      ]),
    );

    expect(turns).toEqual([
      {
        status: "completed",
        entries: [
          { kind: "user", at: T0, text: "fix the build" },
          { kind: "agent", at: T0 + 1000, text: "Running it." },
          { kind: "command", at: T0 + 1000, command: "make", failed: true },
          {
            kind: "tool",
            at: T0 + 1000,
            name: "Read",
            detail: "/a.ts",
            failed: false,
          },
          { kind: "user", at: T0 + 3000, text: "also lint" },
          { kind: "compaction", at: T0 + 4000 },
          { kind: "agent", at: T0 + 6000, text: "Done." },
        ],
      },
      {
        status: "completed",
        entries: [{ kind: "agent", at: T0 + 8000, text: "Task finished." }],
      },
      {
        status: "interrupted",
        entries: [{ kind: "user", at: T0 + 9000, text: "! ls" }],
      },
    ]);
  });

  it("reads Codex turns", () => {
    expect(
      codexHistory({
        thread: {
          turns: [
            {
              status: "completed",
              startedAt: 10,
              completedAt: 12,
              items: [
                {
                  type: "userMessage",
                  startedAtMs: 10_500,
                  content: [{ type: "text", text: "read it" }],
                },
                {
                  type: "commandExecution",
                  startedAtMs: 11_000,
                  command: "/bin/zsh -lc 'cat note.txt'",
                  status: "completed",
                  exitCode: 1,
                },
                { type: "reasoning", summary: ["hidden"], content: [] },
                { type: "agentMessage", startedAtMs: 12_000, text: "hello" },
              ],
            },
          ],
        },
      }),
    ).toEqual([
      {
        status: "completed",
        entries: [
          { kind: "user", at: 10_500, text: "read it" },
          {
            kind: "command",
            at: 11_000,
            command: "cat note.txt",
            failed: true,
          },
          { kind: "agent", at: 12_000, text: "hello" },
        ],
      },
    ]);
  });

  it("reads the updates Grok replays when it loads a session", () => {
    const update = (at: number, value: object) => ({
      method: "session/update",
      params: { update: value, _meta: { agentTimestampMs: at } },
    });
    const chunk = (kind: string, text: string) => ({
      sessionUpdate: kind,
      content: { type: "text", text },
    });
    expect(
      grokHistory([
        update(1, chunk("user_message_chunk", "read it")),
        update(2, chunk("agent_thought_chunk", "hidden")),
        update(3, chunk("agent_message_chunk", "Read")),
        update(4, chunk("agent_message_chunk", "ing.")),
        update(5, {
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          title: "Execute",
          rawInput: { command: "cat note.txt" },
        }),
        update(6, {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          status: "failed",
        }),
        update(7, chunk("user_message_chunk", "thanks")),
      ]),
    ).toEqual([
      {
        status: "completed",
        entries: [
          { kind: "user", at: 1, text: "read it" },
          { kind: "agent", at: 3, text: "Reading." },
          { kind: "command", at: 5, command: "cat note.txt", failed: true },
        ],
      },
      {
        status: "completed",
        entries: [{ kind: "user", at: 7, text: "thanks" }],
      },
    ]);
  });

  it("drops the oldest turns of a very long session", () => {
    const turn = (text: string) => ({
      status: "completed" as const,
      entries: [{ kind: "agent" as const, at: 1, text }],
    });
    const limited = limitHistory([
      turn("a".repeat(5_000_000)),
      turn("b".repeat(5_000_000)),
      turn("c"),
    ]);
    expect(limited.omittedTurns).toBe(1);
    expect(limited.turns).toHaveLength(2);
  });
});
