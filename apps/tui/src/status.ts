import type { ThreadQueuedMessage } from "@bb/domain";
import { isRunning, type SessionState } from "./session.js";

const SPINNER = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
const CONTEXT_WARNING_RATIO = 0.8;

export function formatTokens(count: number): string {
  return count >= 1000 ? `${Math.round(count / 1000)}k` : String(count);
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(Math.floor(ms / 1000), 0);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function spinnerGlyph(frame: number): string {
  return SPINNER[frame % SPINNER.length] ?? "·";
}

export function workingLine(state: SessionState, now: number): string | null {
  if (!isRunning(state.thread)) return null;
  const verb =
    state.thread?.status === "stopping"
      ? "Stopping…"
      : state.thread?.status === "starting"
        ? "Starting…"
        : "Working…";
  const parts = [
    ...(state.liveStartedAt === null
      ? []
      : [formatElapsed(now - state.liveStartedAt)]),
    ...(state.contextUsage === null
      ? []
      : [`${formatTokens(state.contextUsage.used)} tokens`]),
    "esc to interrupt",
  ];
  return `${verb} (${parts.join(" · ")})`;
}

export function statusLine(state: SessionState, folder: string): string {
  const parts: string[] = [];
  parts.push(state.thread?.status ?? (state.threadId === null ? "new" : "…"));
  if (state.contextUsage !== null) {
    parts.push(
      `${formatTokens(state.contextUsage.used)}/${formatTokens(state.contextUsage.window)} ctx`,
    );
  }
  const model = state.composer.model ?? state.execution.model;
  const effort =
    state.composer.reasoningLevel ?? state.execution.reasoningLevel;
  const modelText = [model, effort].filter(Boolean).join(" ");
  if (modelText !== "") parts.push(modelText);
  parts.push(state.machineName ?? folder);
  if (state.threadId !== null) parts.push(state.threadId);
  if (state.verbose) parts.push("details on");
  if (state.connection !== "connected") parts.push(state.connection);
  const title = state.thread?.title ?? state.thread?.titleFallback;
  if (title) parts.push(title);
  return parts.join(" · ");
}

export function todoLines(state: SessionState): string[] {
  const items = state.todos?.items ?? [];
  if (items.length === 0) return [];
  if (
    !isRunning(state.thread) &&
    items.every((item) => item.status === "completed")
  ) {
    return [];
  }
  return items.map((item) => {
    switch (item.status) {
      case "completed":
        return `☒ ${item.text}`;
      case "in_progress":
        return `◼ ${item.text}`;
      case "pending":
        return `☐ ${item.text}`;
    }
  });
}

export function queuedText(message: ThreadQueuedMessage): string {
  const text = message.content
    .map((part) => (part.type === "text" ? part.text : `[${part.type}]`))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text === "" ? "(empty message)" : text;
}

export function hintLines(state: SessionState, now: number): string[] {
  const hints: string[] = [];
  if (state.modelFallback !== null) {
    hints.push(`⚠ ${state.modelFallback.message}`);
  }
  if (state.planActive) {
    hints.push(
      "⏸ Plan mode is on. Reply to refine the plan, or /cancel-plan to leave it.",
    );
  }
  if (isRunning(state.thread)) return hints;
  if (state.thread?.failedTurn) {
    hints.push("The last turn failed. /retry runs it again.");
  }
  const usage = state.contextUsage;
  if (usage !== null) {
    const ratio = usage.window > 0 ? usage.used / usage.window : 0;
    if (ratio >= CONTEXT_WARNING_RATIO) {
      hints.push(
        `Context is ${Math.round(ratio * 100)}% full. /compact summarises older turns.`,
      );
    } else if (
      usage.compactionOfferAt !== null &&
      now >= usage.compactionOfferAt
    ) {
      hints.push(
        `The prompt cache has expired, so the next turn rereads ${formatTokens(usage.used)} tokens. /compact makes it cheaper.`,
      );
    }
  }
  return hints;
}
