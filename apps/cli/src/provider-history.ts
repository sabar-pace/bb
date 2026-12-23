import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { AdoptHistoryEntry, AdoptHistoryTurn } from "@bb/server-contract";
import { z } from "zod";
import { withJsonRpcAgent } from "./json-rpc-agent.js";
import {
  claudeSessionFile,
  defaultLocalSessionEnv,
  type LocalSessionEnv,
} from "./provider-sessions.js";

export interface LocalProviderHistory {
  turns: AdoptHistoryTurn[];
  omittedTurns: number;
}

const MAX_HISTORY_CHARS = 8_000_000;
const MAX_TURNS = 20_000;
const MAX_TEXT_CHARS = 100_000;
const MAX_COMMAND_CHARS = 2_000;
const MAX_DETAIL_CHARS = 300;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function limitHistory(turns: AdoptHistoryTurn[]): LocalProviderHistory {
  let size = 0;
  let first = turns.length;
  while (first > 0 && turns.length - first < MAX_TURNS) {
    size += JSON.stringify(turns[first - 1]).length;
    if (size > MAX_HISTORY_CHARS) break;
    first -= 1;
  }
  return { turns: turns.slice(first), omittedTurns: first };
}

class HistoryBuilder {
  readonly turns: AdoptHistoryTurn[] = [];
  private current: AdoptHistoryTurn | null = null;

  startTurn(): void {
    this.current = null;
  }

  add(entry: AdoptHistoryEntry): AdoptHistoryEntry {
    if (this.current === null) {
      this.current = { status: "completed", entries: [] };
      this.turns.push(this.current);
    }
    this.current.entries.push(entry);
    return entry;
  }

  text(kind: "user" | "agent", at: number, text: string): void {
    if (text.trim().length === 0) return;
    this.add({ kind, at, text: clip(text, MAX_TEXT_CHARS) });
  }

  command(at: number, command: string, failed: boolean): AdoptHistoryEntry {
    return this.add({
      kind: "command",
      at,
      command: clip(command, MAX_COMMAND_CHARS) || "(empty)",
      failed,
    });
  }

  tool(
    at: number,
    name: string,
    detail: string | null,
    failed: boolean,
  ): AdoptHistoryEntry {
    return this.add({
      kind: "tool",
      at,
      name,
      detail: detail === null ? null : clip(detail, MAX_DETAIL_CHARS),
      failed,
    });
  }

  setStatus(status: AdoptHistoryTurn["status"]): void {
    if (this.current !== null) this.current.status = status;
  }
}

const TOOL_DETAIL_KEYS = [
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "description",
  "title",
  "prompt",
];

function toolDetail(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const key of TOOL_DETAIL_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

const claudeBlockSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  is_error: z.boolean().nullish(),
});
const claudeContentSchema = z.union([z.string(), z.array(claudeBlockSchema)]);
const claudeOriginSchema = z.object({ kind: z.string() }).nullish();
const claudeRecordSchema = z.object({
  type: z.string(),
  subtype: z.string().nullish(),
  timestamp: z.string().optional(),
  isMeta: z.boolean().nullish(),
  isSidechain: z.boolean().nullish(),
  isCompactSummary: z.boolean().nullish(),
  origin: claudeOriginSchema,
  message: z.object({ content: claudeContentSchema }).optional(),
  attachment: z
    .object({
      type: z.string(),
      commandMode: z.string().nullish(),
      prompt: claudeContentSchema.optional(),
      origin: claudeOriginSchema,
    })
    .optional(),
});

function claudeText(content: z.infer<typeof claudeContentSchema>): string {
  if (typeof content === "string") return content;
  return content
    .flatMap((block) =>
      block.type === "text"
        ? [block.text ?? ""]
        : block.type === "image"
          ? ["[image]"]
          : [],
    )
    .join("\n");
}

export function claudeUserText(raw: string): string | null {
  const text = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, "")
    .replace(/<\/?pasted_content\b[^>]*>/gu, "")
    .trim();
  const shell = /^<bash-input>([\s\S]*?)<\/bash-input>/u.exec(text);
  if (shell) return `! ${shell[1]?.trim() ?? ""}`;
  const command = /<command-name>\s*([^<]*?)\s*<\/command-name>/u.exec(text);
  if (command && /^<command-(?:name|message)>/u.test(text)) {
    const commandArgs = /<command-args>([\s\S]*?)<\/command-args>/u.exec(text);
    return `${command[1] ?? ""} ${commandArgs?.[1] ?? ""}`.trim();
  }
  if (
    text.length === 0 ||
    /^<(?:bash-std(?:out|err)|local-command-|task-notification)/u.test(text)
  ) {
    return null;
  }
  return text;
}

export async function readClaudeHistory(
  lines: AsyncIterable<string>,
): Promise<AdoptHistoryTurn[]> {
  const builder = new HistoryBuilder();
  const tools = new Map<string, AdoptHistoryEntry>();
  let at = 0;
  for await (const line of lines) {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = claudeRecordSchema.safeParse(json);
    if (!parsed.success || parsed.data.isSidechain === true) continue;
    const record = parsed.data;
    const time = Date.parse(record.timestamp ?? "");
    if (Number.isFinite(time)) at = Math.max(at, time);

    if (record.type === "system" && record.subtype === "compact_boundary") {
      builder.add({ kind: "compaction", at });
      continue;
    }
    if (
      record.type === "attachment" &&
      record.attachment?.type === "queued_command"
    ) {
      const { commandMode, origin, prompt } = record.attachment;
      if (
        prompt !== undefined &&
        (commandMode ?? "prompt") === "prompt" &&
        (origin?.kind ?? "human") === "human"
      ) {
        const text = claudeUserText(claudeText(prompt));
        if (text !== null) builder.text("user", at, text);
      }
      continue;
    }
    if (record.message === undefined) continue;
    const { content } = record.message;
    if (record.type === "assistant") {
      const blocks =
        typeof content === "string"
          ? [{ type: "text", text: content }]
          : content;
      for (const block of blocks) {
        if (block.type === "text") {
          builder.text("agent", at, block.text ?? "");
        } else if (block.type === "tool_use" && "name" in block) {
          const input = z
            .object({ command: z.string() })
            .safeParse(block.input);
          const entry =
            block.name === "Bash" && input.success
              ? builder.command(at, input.data.command, false)
              : builder.tool(
                  at,
                  block.name || "tool",
                  toolDetail(block.input),
                  false,
                );
          if (block.id !== undefined) tools.set(block.id, entry);
        }
      }
      continue;
    }
    if (record.type !== "user" || record.isCompactSummary === true) continue;
    if (typeof content !== "string") {
      const results = content.filter((block) => block.type === "tool_result");
      for (const result of results) {
        const entry = tools.get(result.tool_use_id ?? "");
        if (
          result.is_error === true &&
          (entry?.kind === "command" || entry?.kind === "tool")
        ) {
          entry.failed = true;
        }
      }
      if (results.length > 0) continue;
    }
    const raw = claudeText(content);
    if (raw.startsWith("[Request interrupted by user")) {
      builder.setStatus("interrupted");
      continue;
    }
    if ((record.origin?.kind ?? "human") !== "human") {
      builder.startTurn();
      continue;
    }
    if (record.isMeta === true) continue;
    const text = claudeUserText(raw);
    if (text === null) continue;
    builder.startTurn();
    builder.text("user", at, text);
  }
  return builder.turns;
}

const codexItemSchema = z
  .object({
    type: z.string(),
    startedAtMs: z.number().nullish(),
    completedAtMs: z.number().nullish(),
    text: z.string().nullish(),
    content: z.unknown().optional(),
    command: z.string().nullish(),
    status: z.string().nullish(),
    exitCode: z.number().nullish(),
    changes: z.array(z.object({ path: z.string() })).nullish(),
    server: z.string().nullish(),
    tool: z.string().nullish(),
    arguments: z.unknown().optional(),
    query: z.string().nullish(),
    prompt: z.string().nullish(),
  })
  .passthrough();
const codexThreadSchema = z.object({
  thread: z.object({
    turns: z.array(
      z.object({
        status: z.string(),
        startedAt: z.number().nullish(),
        completedAt: z.number().nullish(),
        items: z.array(codexItemSchema),
      }),
    ),
  }),
});

const codexContentSchema = z.array(
  z.object({ type: z.string(), text: z.string().optional() }),
);

function codexCommand(command: string): string {
  const wrapped = /^(?:\/\S*\/)?(?:ba|z)?sh -lc '([^']*)'$/u.exec(command);
  return wrapped?.[1] ?? command;
}

export function codexHistory(response: unknown): AdoptHistoryTurn[] {
  const { thread } = codexThreadSchema.parse(response);
  const builder = new HistoryBuilder();
  let at = 0;
  for (const turn of thread.turns) {
    builder.startTurn();
    at = Math.max(at, (turn.startedAt ?? 0) * 1000);
    for (const item of turn.items) {
      at = Math.max(at, item.startedAtMs ?? item.completedAtMs ?? 0);
      const failed = item.status === "failed" || item.status === "declined";
      switch (item.type) {
        case "userMessage": {
          const content = codexContentSchema.safeParse(item.content);
          const text = (content.success ? content.data : [])
            .map((part) =>
              part.type === "text" ? (part.text ?? "") : `[${part.type}]`,
            )
            .join("\n");
          builder.text("user", at, text);
          break;
        }
        case "agentMessage":
        case "plan":
          builder.text("agent", at, item.text ?? "");
          break;
        case "commandExecution":
          builder.command(
            at,
            codexCommand(item.command ?? ""),
            failed || (item.exitCode ?? 0) !== 0,
          );
          break;
        case "fileChange":
          builder.tool(
            at,
            "Edit",
            (item.changes ?? []).map((change) => change.path).join(", ") ||
              null,
            failed,
          );
          break;
        case "mcpToolCall":
        case "dynamicToolCall":
        case "collabAgentToolCall":
          builder.tool(
            at,
            [item.server, item.tool].filter(Boolean).join(": ") || "tool",
            item.prompt ?? toolDetail(item.arguments),
            failed,
          );
          break;
        case "webSearch":
          builder.tool(at, "Web search", item.query ?? null, failed);
          break;
        case "contextCompaction":
          builder.add({ kind: "compaction", at });
          break;
      }
    }
    builder.setStatus(
      turn.status === "failed" || turn.status === "interrupted"
        ? turn.status
        : "completed",
    );
  }
  return builder.turns;
}

const grokUpdateSchema = z.object({
  update: z
    .object({
      sessionUpdate: z.string(),
      content: z.unknown().optional(),
      toolCallId: z.string().optional(),
      title: z.string().nullish(),
      status: z.string().nullish(),
      rawInput: z.unknown().optional(),
      _meta: z
        .object({
          "x.ai/tool": z.object({ label: z.string().optional() }).nullish(),
        })
        .nullish(),
    })
    .passthrough(),
  _meta: z
    .object({ agentTimestampMs: z.number().nullish() })
    .passthrough()
    .nullish(),
});
const grokTextSchema = z.object({ type: z.literal("text"), text: z.string() });

export function grokHistory(
  notifications: readonly { method: string; params: unknown }[],
): AdoptHistoryTurn[] {
  const builder = new HistoryBuilder();
  const tools = new Map<string, AdoptHistoryEntry>();
  let at = 0;
  const chunks: { kind: "user" | "agent"; texts: string[]; at: number } = {
    kind: "agent",
    texts: [],
    at: 0,
  };
  const flush = () => {
    if (chunks.texts.length === 0) return;
    const text = chunks.texts.join("");
    chunks.texts = [];
    if (chunks.kind === "agent") {
      builder.text("agent", chunks.at, text);
      return;
    }
    builder.startTurn();
    builder.text("user", chunks.at, claudeUserText(text) ?? "");
  };
  for (const { method, params } of notifications) {
    if (method !== "session/update") continue;
    const parsed = grokUpdateSchema.safeParse(params);
    if (!parsed.success) continue;
    const { update, _meta: meta } = parsed.data;
    at = Math.max(at, meta?.agentTimestampMs ?? 0);
    switch (update.sessionUpdate) {
      case "user_message_chunk":
      case "agent_message_chunk": {
        const kind =
          update.sessionUpdate === "user_message_chunk" ? "user" : "agent";
        const content = grokTextSchema.safeParse(update.content);
        const text = content.success ? content.data.text : "[attachment]";
        if (chunks.kind !== kind) flush();
        if (chunks.texts.length === 0) {
          chunks.kind = kind;
          chunks.at = at;
        }
        chunks.texts.push(text);
        break;
      }
      case "agent_thought_chunk":
        flush();
        break;
      case "tool_call": {
        flush();
        const input = z
          .object({ command: z.string() })
          .safeParse(update.rawInput);
        const failed = update.status === "failed";
        const entry = input.success
          ? builder.command(at, input.data.command, failed)
          : builder.tool(
              at,
              update._meta?.["x.ai/tool"]?.label || "Tool",
              toolDetail(update.rawInput) ?? update.title ?? null,
              failed,
            );
        if (update.toolCallId !== undefined) {
          tools.set(update.toolCallId, entry);
        }
        break;
      }
      case "tool_call_update": {
        const entry = tools.get(update.toolCallId ?? "");
        if (
          update.status === "failed" &&
          (entry?.kind === "command" || entry?.kind === "tool")
        ) {
          entry.failed = true;
        }
        break;
      }
    }
  }
  flush();
  return builder.turns;
}

const grokInitializeSchema = z.object({
  authMethods: z.array(z.object({ id: z.string() })).nullish(),
});

async function readCodex(
  folder: string,
  sessionId: string,
): Promise<AdoptHistoryTurn[]> {
  return withJsonRpcAgent(
    { command: "codex", args: ["app-server"], cwd: folder },
    async (agent) => {
      await agent.request("initialize", {
        clientInfo: { name: "bb", version: "1.0.0", title: null },
        capabilities: { experimentalApi: true },
      });
      agent.notify("initialized");
      return codexHistory(
        await agent.request("thread/read", {
          threadId: sessionId,
          includeTurns: true,
        }),
      );
    },
  );
}

async function readGrok(
  folder: string,
  sessionId: string,
): Promise<AdoptHistoryTurn[]> {
  return withJsonRpcAgent(
    { command: "grok", args: ["agent", "stdio"], cwd: folder },
    async (agent) => {
      const { authMethods } = grokInitializeSchema.parse(
        await agent.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
        }),
      );
      if (authMethods?.some((method) => method.id === "cached_token")) {
        await agent.request("authenticate", {
          methodId: "cached_token",
          _meta: { headless: true },
        });
      }
      await agent.request("session/load", {
        sessionId,
        cwd: folder,
        mcpServers: [],
      });
      return grokHistory(agent.notifications);
    },
  );
}

export async function readLocalProviderHistory(args: {
  providerId: string;
  folder: string;
  sessionId: string;
  sessionEnv?: LocalSessionEnv;
}): Promise<LocalProviderHistory> {
  const { folder, providerId, sessionId } = args;
  switch (providerId) {
    case "claude-code": {
      const file = claudeSessionFile(
        args.sessionEnv ?? defaultLocalSessionEnv(),
        folder,
        sessionId,
      );
      const lines = createInterface({
        input: createReadStream(file, { encoding: "utf8" }),
        crlfDelay: Infinity,
      });
      return limitHistory(await readClaudeHistory(lines));
    }
    case "codex":
      return limitHistory(await readCodex(folder, sessionId));
    case "acp-grok":
      return limitHistory(await readGrok(folder, sessionId));
    default:
      return { turns: [], omittedTurns: 0 };
  }
}
