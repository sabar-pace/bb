export interface EditorState {
  readonly text: string;
  readonly cursor: number;
}

export const EMPTY_EDITOR: EditorState = { text: "", cursor: 0 };

export type EditorAction =
  | { readonly type: "insert"; readonly text: string }
  | { readonly type: "backspace" }
  | { readonly type: "delete" }
  | { readonly type: "left" }
  | { readonly type: "right" }
  | { readonly type: "wordLeft" }
  | { readonly type: "wordRight" }
  | { readonly type: "lineStart" }
  | { readonly type: "lineEnd" }
  | { readonly type: "deleteToLineStart" }
  | { readonly type: "deleteToLineEnd" }
  | { readonly type: "deleteWordLeft" }
  | { readonly type: "set"; readonly text: string };

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function lineStart(text: string, cursor: number): number {
  return text.lastIndexOf("\n", cursor - 1) + 1;
}

function lineEnd(text: string, cursor: number): number {
  const next = text.indexOf("\n", cursor);
  return next === -1 ? text.length : next;
}

function wordLeft(text: string, cursor: number): number {
  let index = cursor;
  while (index > 0 && /\s/.test(text[index - 1] ?? "")) index -= 1;
  while (index > 0 && !/\s/.test(text[index - 1] ?? "")) index -= 1;
  return index;
}

function wordRight(text: string, cursor: number): number {
  let index = cursor;
  while (index < text.length && /\s/.test(text[index] ?? "")) index += 1;
  while (index < text.length && !/\s/.test(text[index] ?? "")) index += 1;
  return index;
}

function splice(
  state: EditorState,
  from: number,
  to: number,
  insert: string,
): EditorState {
  return {
    text: state.text.slice(0, from) + insert + state.text.slice(to),
    cursor: from + insert.length,
  };
}

export function applyEditorAction(
  state: EditorState,
  action: EditorAction,
): EditorState {
  const { text } = state;
  const cursor = clamp(state.cursor, 0, text.length);
  switch (action.type) {
    case "insert":
      return splice(state, cursor, cursor, action.text.replace(/\r\n?/g, "\n"));
    case "backspace":
      return cursor === 0 ? state : splice(state, cursor - 1, cursor, "");
    case "delete":
      return cursor === text.length
        ? state
        : splice(state, cursor, cursor + 1, "");
    case "left":
      return { text, cursor: Math.max(cursor - 1, 0) };
    case "right":
      return { text, cursor: Math.min(cursor + 1, text.length) };
    case "wordLeft":
      return { text, cursor: wordLeft(text, cursor) };
    case "wordRight":
      return { text, cursor: wordRight(text, cursor) };
    case "lineStart":
      return { text, cursor: lineStart(text, cursor) };
    case "lineEnd":
      return { text, cursor: lineEnd(text, cursor) };
    case "deleteToLineStart":
      return splice(state, lineStart(text, cursor), cursor, "");
    case "deleteToLineEnd": {
      const end = lineEnd(text, cursor);

      return splice(state, cursor, end === cursor ? end + 1 : end, "");
    }
    case "deleteWordLeft":
      return splice(state, wordLeft(text, cursor), cursor, "");
    case "set":
      return { text: action.text, cursor: action.text.length };
  }
}

export function cursorOnFirstLine(state: EditorState): boolean {
  return !state.text.slice(0, state.cursor).includes("\n");
}

export function cursorOnLastLine(state: EditorState): boolean {
  return !state.text.slice(state.cursor).includes("\n");
}

export function moveCursorVertically(
  state: EditorState,
  direction: -1 | 1,
): EditorState {
  const { text, cursor } = state;
  const start = lineStart(text, cursor);
  const column = cursor - start;
  if (direction === -1) {
    if (start === 0) return state;
    const previousStart = lineStart(text, start - 1);
    const previousLength = start - 1 - previousStart;
    return { text, cursor: previousStart + Math.min(column, previousLength) };
  }
  const end = lineEnd(text, cursor);
  if (end === text.length) return state;
  const nextStart = end + 1;
  const nextLength = lineEnd(text, nextStart) - nextStart;
  return { text, cursor: nextStart + Math.min(column, nextLength) };
}

export interface PromptHistory {
  readonly entries: readonly string[];
  readonly index: number | null;
  readonly draft: string;
}

export const EMPTY_HISTORY: PromptHistory = {
  entries: [],
  index: null,
  draft: "",
};

export function recordPrompt(
  history: PromptHistory,
  prompt: string,
): PromptHistory {
  const trimmed = prompt.trim();
  if (trimmed === "" || history.entries.at(-1) === prompt) {
    return { ...history, index: null, draft: "" };
  }
  return { entries: [...history.entries, prompt], index: null, draft: "" };
}

export function stepHistory(
  history: PromptHistory,
  current: string,
  direction: -1 | 1,
): { history: PromptHistory; text: string } | null {
  const { entries } = history;
  if (entries.length === 0) return null;
  if (history.index === null) {
    if (direction === 1) return null;
    const index = entries.length - 1;
    return {
      history: { entries, index, draft: current },
      text: entries[index] ?? "",
    };
  }
  const index = history.index + direction;
  if (index < 0) return null;
  if (index >= entries.length) {
    return {
      history: { entries, index: null, draft: "" },
      text: history.draft,
    };
  }
  return {
    history: { entries, index, draft: history.draft },
    text: entries[index] ?? "",
  };
}
