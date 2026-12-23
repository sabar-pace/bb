import { randomUUID } from "node:crypto";
import type { AppendStoredThreadEventArgs } from "@bb/db";
import {
  threadScope,
  turnScope,
  type RecordedThreadExecutionOptions,
  type ThreadEventItem,
} from "@bb/domain";
import type { AdoptHistoryEntry, AdoptHistoryTurn } from "@bb/server-contract";
import { createClientTurnRequestId } from "./thread-events.js";

const TITLE_MAX_LENGTH = 80;

export interface AdoptHistoryTarget {
  environmentId: string;
  execution: RecordedThreadExecutionOptions;
  path: string;
  sessionId: string;
  threadId: string;
}

export function adoptHistoryTitle(
  history: readonly AdoptHistoryTurn[],
): string | null {
  for (const turn of history) {
    for (const entry of turn.entries) {
      if (entry.kind !== "user") continue;
      const line = entry.text.trim().split("\n")[0]?.trim() ?? "";
      if (line.length === 0) continue;
      return line.length > TITLE_MAX_LENGTH
        ? `${line.slice(0, TITLE_MAX_LENGTH - 1)}…`
        : line;
    }
  }
  return null;
}

function historyItem(
  entry: Extract<AdoptHistoryEntry, { kind: "agent" | "command" | "tool" }>,
  id: string,
  path: string,
): ThreadEventItem {
  switch (entry.kind) {
    case "agent":
      return { type: "agentMessage", id, text: entry.text };
    case "command":
      return {
        type: "commandExecution",
        id,
        command: entry.command,
        cwd: path,
        status: entry.failed ? "failed" : "completed",
        approvalStatus: null,
      };
    case "tool":
      return {
        type: "toolCall",
        id,
        tool: entry.name,
        ...(entry.detail === null
          ? {}
          : { arguments: { input: entry.detail } }),
        status: entry.failed ? "failed" : "completed",
      };
  }
}

function turnEvents(
  target: AdoptHistoryTarget,
  turn: AdoptHistoryTurn,
): AppendStoredThreadEventArgs[] {
  const { environmentId, sessionId, threadId } = target;
  const turnId = `adopted_${randomUUID()}`;
  const scope = turnScope(turnId);
  const inTurn = {
    threadId,
    environmentId,
    providerThreadId: sessionId,
    scope,
  };
  const events: AppendStoredThreadEventArgs[] = [];
  let at = turn.entries[0]?.at ?? 0;
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    events.push({
      ...inTurn,
      createdAt: at,
      type: "turn/started",
      data: { providerThreadId: sessionId },
    });
  };
  turn.entries.forEach((entry, index) => {
    at = Math.max(at, entry.at);
    if (entry.kind === "user") {
      const requestId = createClientTurnRequestId();
      events.push({
        threadId,
        environmentId,
        createdAt: at,
        scope: threadScope(),
        type: "client/turn/requested",
        data: {
          direction: "outbound",
          source: "tell",
          initiator: "user",
          senderThreadId: null,
          requestId,
          input: [{ type: "text", text: entry.text, mentions: [] }],
          target: started
            ? { kind: "steer", expectedTurnId: turnId }
            : { kind: "new-turn" },
          request: { method: "turn/start", params: {} },
          execution: target.execution,
        },
      });
      start();
      events.push({
        ...inTurn,
        createdAt: at,
        type: "turn/input/accepted",
        data: { providerThreadId: sessionId, clientRequestId: requestId },
      });
      return;
    }
    start();
    if (entry.kind === "compaction") {
      events.push({
        ...inTurn,
        createdAt: at,
        type: "thread/compacted",
        data: { providerThreadId: sessionId },
      });
      return;
    }
    events.push({
      ...inTurn,
      createdAt: at,
      type: "item/completed",
      data: {
        providerThreadId: sessionId,
        item: historyItem(entry, `${turnId}:${index}`, target.path),
      },
    });
  });
  events.push({
    ...inTurn,
    createdAt: at,
    type: "turn/completed",
    data: { providerThreadId: sessionId, status: turn.status },
  });
  return events;
}

export function buildAdoptHistoryEvents(
  target: AdoptHistoryTarget,
  history: readonly AdoptHistoryTurn[],
): AppendStoredThreadEventArgs[] {
  if (history.length === 0) return [];
  return [
    ...history.flatMap((turn) => turnEvents(target, turn)),
    {
      threadId: target.threadId,
      environmentId: target.environmentId,
      scope: threadScope(),
      type: "system/operation",
      data: {
        operation: "session_adoption",
        status: "completed",
        message:
          "Messages above were imported from the session's own history. Command output was left out.",
        operationId: randomUUID(),
      },
    },
  ];
}
