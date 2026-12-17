import { fuzzyMatchText } from "@bb/fuzzy-match";
import type { ProviderCommand } from "@bb/server-contract";
import type { EditorState } from "./editor.js";
import { SLASH_COMMANDS } from "./slash-commands.js";

export type TypeaheadContext =
  | {
      readonly kind: "command";
      readonly query: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "path";
      readonly query: string;
      readonly start: number;
      readonly end: number;
    };

export function typeaheadContext(editor: EditorState): TypeaheadContext | null {
  const { text, cursor } = editor;
  let start = cursor;
  while (start > 0 && !/\s/.test(text[start - 1] ?? "")) start -= 1;
  const token = text.slice(start, cursor);
  if (token.startsWith("/") && start === 0 && !token.startsWith("//")) {
    return { kind: "command", query: token.slice(1), start, end: cursor };
  }
  if (token.startsWith("@")) {
    return { kind: "path", query: token.slice(1), start, end: cursor };
  }
  return null;
}

export interface CommandOption {
  readonly name: string;
  readonly description: string;
  readonly argumentHint: string | null;
  readonly local: boolean;
  readonly runOnSelect: boolean;
}

const LOCAL_ONLY = new Set(SLASH_COMMANDS.map((spec) => spec.name));

export function commandOptions(
  serverCommands: readonly ProviderCommand[],
): CommandOption[] {
  const local: CommandOption[] = SLASH_COMMANDS.map((spec) => {
    const argumentHint = spec.usage.includes(" ")
      ? spec.usage.slice(spec.usage.indexOf(" ") + 1)
      : null;
    return {
      name: spec.name,
      description: spec.description,
      argumentHint,
      local: true,
      runOnSelect: argumentHint === null,
    };
  });
  const server: CommandOption[] = serverCommands
    .filter((command) => !LOCAL_ONLY.has(command.name))
    .map((command) => ({
      name: command.name,
      description:
        command.description ??
        (command.source === "skill" ? "Skill" : `${command.origin} command`),
      argumentHint: command.argumentHint,
      local: false,
      runOnSelect: command.submitOnSelect,
    }));
  return [...local, ...server];
}

export function filterCommands(
  options: readonly CommandOption[],
  query: string,
  limit: number,
): CommandOption[] {
  return fuzzyMatchText({
    items: options,
    query,
    getText: (option) => option.name,
    limit,
  }).map((match) => match.item);
}

export function applyCompletion(
  editor: EditorState,
  context: TypeaheadContext,
  replacement: string,
): EditorState {
  const after = editor.text.slice(context.end);
  const spacer = after.startsWith(" ") ? "" : " ";
  const text =
    editor.text.slice(0, context.start) + replacement + spacer + after;
  return {
    text,
    cursor: context.start + replacement.length + spacer.length,
  };
}
