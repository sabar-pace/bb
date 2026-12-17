export interface SlashCommandSpec {
  readonly name: string;
  readonly usage: string;
  readonly description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  { name: "help", usage: "/help", description: "Show commands and keys" },
  {
    name: "new",
    usage: "/new",
    description: "Start a new thread in this folder",
  },
  {
    name: "threads",
    usage: "/threads",
    description: "Pick a recent thread in this folder",
  },
  {
    name: "open",
    usage: "/open <thread-id>",
    description: "Switch to another thread",
  },
  {
    name: "model",
    usage: "/model",
    description: "Pick the model and reasoning effort for the next message",
  },
  { name: "stop", usage: "/stop", description: "Stop the running turn" },
  { name: "retry", usage: "/retry", description: "Retry the failed turn" },
  {
    name: "compact",
    usage: "/compact",
    description: "Compact the thread's context",
  },
  {
    name: "clear",
    usage: "/clear",
    description: "Start a fresh context in this thread",
  },
  {
    name: "queue",
    usage: "/queue",
    description: "Send or delete queued messages",
  },
  {
    name: "tasks",
    usage: "/tasks",
    description: "Stop running background commands",
  },
  {
    name: "cancel-plan",
    usage: "/cancel-plan",
    description: "Leave plan mode without carrying out the plan",
  },
  {
    name: "move",
    usage: "/move <machine> [path]",
    description: "Move the thread to another machine",
  },
  { name: "exit", usage: "/exit", description: "Leave the TUI" },
];

type NoArgumentCommand =
  | "help"
  | "new"
  | "threads"
  | "model"
  | "stop"
  | "retry"
  | "compact"
  | "clear"
  | "queue"
  | "tasks"
  | "cancel-plan"
  | "exit";

const NO_ARGUMENT_COMMANDS: ReadonlySet<string> = new Set<NoArgumentCommand>([
  "help",
  "new",
  "threads",
  "model",
  "stop",
  "retry",
  "compact",
  "clear",
  "queue",
  "tasks",
  "cancel-plan",
  "exit",
]);

export type SlashCommand =
  | { readonly name: NoArgumentCommand }
  | { readonly name: "open"; readonly threadId: string }
  | {
      readonly name: "move";
      readonly machine: string;
      readonly path: string | null;
    };

export type SlashCommandParse =
  | { readonly kind: "prompt" }
  | { readonly kind: "command"; readonly command: SlashCommand }
  | { readonly kind: "agent-command"; readonly name: string }
  | { readonly kind: "error"; readonly message: string };

export function parseSlashCommand(
  input: string,
  agentCommands: ReadonlySet<string> = new Set(),
): SlashCommandParse {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return { kind: "prompt" };
  }
  const [rawName = "", ...args] = trimmed.slice(1).split(/\s+/);
  const name = rawName.toLowerCase();
  const usage = SLASH_COMMANDS.find((spec) => spec.name === name)?.usage;
  const tooMany = (max: number): SlashCommandParse | null =>
    args.length > max
      ? { kind: "error", message: `Usage: ${usage ?? `/${name}`}` }
      : null;
  if (NO_ARGUMENT_COMMANDS.has(name)) {
    return (
      tooMany(0) ?? {
        kind: "command",
        command: { name: name as NoArgumentCommand },
      }
    );
  }
  switch (name) {
    case "quit":
      return tooMany(0) ?? { kind: "command", command: { name: "exit" } };
    case "open": {
      const threadId = args[0];
      if (threadId === undefined) {
        return { kind: "error", message: "Usage: /open <thread-id>" };
      }
      return tooMany(1) ?? { kind: "command", command: { name, threadId } };
    }
    case "move": {
      const machine = args[0];
      if (machine === undefined) {
        return { kind: "error", message: "Usage: /move <machine> [path]" };
      }
      return (
        tooMany(2) ?? {
          kind: "command",
          command: { name, machine, path: args[1] ?? null },
        }
      );
    }
    default:
      if (agentCommands.has(rawName)) {
        return { kind: "agent-command", name: rawName };
      }
      return {
        kind: "error",
        message: `Unknown command /${rawName}. Type / to see the list, or // to send a message that starts with a slash.`,
      };
  }
}

export function unescapePrompt(input: string): string {
  return input.trimStart().startsWith("//") ? input.replace("//", "/") : input;
}

export function slashCommandHelpLines(): string[] {
  const width = Math.max(...SLASH_COMMANDS.map((spec) => spec.usage.length));
  return [
    ...SLASH_COMMANDS.map(
      (spec) => `${spec.usage.padEnd(width)}  ${spec.description}`,
    ),
    "",
    "Enter sends · Shift+Enter, Ctrl+J or \\ Enter adds a line · / commands · @ files",
    "Shift+Tab cycles mode · Esc stops the turn · Esc Esc edits your last message",
    "Ctrl+O shows tool details · ↑/↓ earlier prompts · Ctrl+C clears, twice exits",
  ];
}
