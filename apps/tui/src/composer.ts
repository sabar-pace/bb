import {
  permissionModeRank,
  type PermissionMode,
  type PromptInput,
  type PromptTextMention,
} from "@bb/domain";
import type { ProviderCommand } from "@bb/server-contract";

export type ComposerMode =
  | { readonly kind: "permission"; readonly mode: PermissionMode }
  | { readonly kind: "plan" };

const CYCLE: readonly ComposerMode[] = [
  { kind: "permission", mode: "accept-edits" },
  { kind: "permission", mode: "auto" },
  { kind: "permission", mode: "full" },
  { kind: "plan" },
];

function sameMode(a: ComposerMode, b: ComposerMode): boolean {
  return a.kind === "plan"
    ? b.kind === "plan"
    : b.kind === "permission" && a.mode === b.mode;
}

function allowed(mode: ComposerMode, ceiling: PermissionMode): boolean {
  return (
    mode.kind === "plan" ||
    permissionModeRank(mode.mode) <= permissionModeRank(ceiling)
  );
}

export function nextComposerMode(
  current: ComposerMode,
  ceiling: PermissionMode,
): ComposerMode {
  const options = CYCLE.filter((mode) => allowed(mode, ceiling));
  const index = options.findIndex((mode) => sameMode(mode, current));
  return options[(index + 1) % options.length] ?? current;
}

export function composerModeLabel(mode: ComposerMode): string {
  if (mode.kind === "plan") return "⏸ plan mode";
  switch (mode.mode) {
    case "accept-edits":
      return "⏵ accept edits";
    case "auto":
      return "⏵⏵ auto";
    case "full":
      return "⏵⏵⏵ full access";
  }
}

export interface AcceptedPath {
  readonly path: string;
  readonly entryKind: "file" | "directory";
}

function commandMention(
  name: string,
  command: ProviderCommand,
  start: number,
): PromptTextMention {
  return {
    start,
    end: start + 1 + name.length,
    resource: {
      kind: "command",
      trigger: "/",
      name,
      source: command.source,
      origin: command.origin,
      label: name,
      argumentHint: command.argumentHint,
    },
  };
}

function pathMentions(
  text: string,
  paths: readonly AcceptedPath[],
): PromptTextMention[] {
  const mentions: PromptTextMention[] = [];
  for (const accepted of paths) {
    const token = `@${accepted.path}`;
    let from = 0;
    for (;;) {
      const start = text.indexOf(token, from);
      if (start === -1) break;
      const end = start + token.length;
      const before = start === 0 ? " " : (text[start - 1] ?? " ");
      const after = text[end] ?? " ";
      if (/\s/.test(before) && /[\s.,;:!?)]/.test(after)) {
        const label =
          accepted.path.replace(/\/+$/, "").split("/").at(-1) ?? accepted.path;
        mentions.push({
          start,
          end,
          resource: {
            kind: "path",
            source: "workspace",
            entryKind: accepted.entryKind,
            path: accepted.path,
            label,
          },
        });
      }
      from = end;
    }
  }
  return mentions.sort((a, b) => a.start - b.start);
}

export function leadingCommandName(text: string): string | null {
  const match = /^\/([\w:.-]+)(?=\s|$)/.exec(text);
  return match?.[1] ?? null;
}

export function buildPromptInput(args: {
  text: string;
  mode: ComposerMode;
  serverCommands: readonly ProviderCommand[];
  paths: readonly AcceptedPath[];
}): PromptInput[] {
  const { text } = args;
  const name = leadingCommandName(text);
  const command =
    name === null
      ? undefined
      : args.serverCommands.find((candidate) => candidate.name === name);
  const usePlan = args.mode.kind === "plan" && command === undefined;
  const prefix = usePlan ? (text.length > 0 ? "/plan " : "/plan") : "";
  const shift = prefix.length;
  const mentions: PromptTextMention[] = [];
  if (usePlan) {
    mentions.push({
      start: 0,
      end: "/plan".length,
      resource: {
        kind: "command",
        trigger: "/",
        name: "plan",
        source: "command",
        origin: "builtin",
        label: "plan",
        argumentHint: null,
      },
    });
  }
  if (command !== undefined && name !== null) {
    mentions.push(commandMention(name, command, 0));
  }
  for (const mention of pathMentions(text, args.paths)) {
    mentions.push({
      ...mention,
      start: mention.start + shift,
      end: mention.end + shift,
    });
  }
  return [{ type: "text", text: prefix + text, mentions }];
}
