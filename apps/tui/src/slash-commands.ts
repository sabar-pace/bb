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
    description: "List recent threads in this folder",
  },
  {
    name: "open",
    usage: "/open <thread-id>",
    description: "Switch to another thread",
  },
  { name: "stop", usage: "/stop", description: "Stop the running turn" },
  {
    name: "compact",
    usage: "/compact",
    description: "Compact the thread's context",
  },
  {
    name: "move",
    usage: "/move <machine> [path]",
    description: "Move the thread to another machine",
  },
  { name: "exit", usage: "/exit", description: "Leave the TUI" },
];

export type SlashCommand =
  | { readonly name: "help" }
  | { readonly name: "new" }
  | { readonly name: "threads" }
  | { readonly name: "open"; readonly threadId: string }
  | { readonly name: "stop" }
  | { readonly name: "compact" }
  | {
      readonly name: "move";
      readonly machine: string;
      readonly path: string | null;
    }
  | { readonly name: "exit" };

export type SlashCommandParse =
  | { readonly kind: "prompt" }
  | { readonly kind: "command"; readonly command: SlashCommand }
  | { readonly kind: "error"; readonly message: string };

export function parseSlashCommand(input: string): SlashCommandParse {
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
  switch (name) {
    case "help":
    case "new":
    case "threads":
    case "stop":
    case "compact":
      return tooMany(0) ?? { kind: "command", command: { name } };
    case "exit":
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
      return {
        kind: "error",
        message: `Unknown command /${rawName}. Type /help for the list.`,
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
    "Enter sends · Shift+Enter, \\ then Enter or Ctrl+J adds a line · Esc stops the turn",
    "PgUp/PgDn scroll · ↑/↓ earlier prompts · Ctrl+C clears, twice exits",
  ];
}
