import { describe, expect, it } from "vitest";
import {
  EMPTY_EDITOR,
  EMPTY_HISTORY,
  applyEditorAction,
  moveCursorVertically,
  recordPrompt,
  stepHistory,
  type EditorAction,
  type EditorState,
} from "../src/editor.js";

function run(state: EditorState, ...actions: EditorAction[]): EditorState {
  return actions.reduce(applyEditorAction, state);
}

describe("applyEditorAction", () => {
  it("inserts at the cursor and normalises pasted line endings", () => {
    const state = run(
      { text: "ad", cursor: 1 },
      { type: "insert", text: "b\r\nc" },
    );
    expect(state).toEqual({ text: "ab\ncd", cursor: 4 });
  });

  it("ignores backspace at the start and delete at the end", () => {
    expect(run({ text: "ab", cursor: 0 }, { type: "backspace" })).toEqual({
      text: "ab",
      cursor: 0,
    });
    expect(run({ text: "ab", cursor: 2 }, { type: "delete" })).toEqual({
      text: "ab",
      cursor: 2,
    });
  });

  it("moves and deletes by word", () => {
    const start = { text: "git commit  --amend", cursor: 19 };
    expect(run(start, { type: "wordLeft" }).cursor).toBe(12);
    expect(run(start, { type: "deleteWordLeft" })).toEqual({
      text: "git commit  ",
      cursor: 12,
    });
    expect(run({ ...start, cursor: 0 }, { type: "wordRight" }).cursor).toBe(3);
  });

  it("keeps line edits within the cursor's line", () => {
    const start = { text: "one\ntwo three\nfour", cursor: 8 };
    expect(run(start, { type: "lineStart" }).cursor).toBe(4);
    expect(run(start, { type: "lineEnd" }).cursor).toBe(13);
    expect(run(start, { type: "deleteToLineStart" })).toEqual({
      text: "one\nthree\nfour",
      cursor: 4,
    });
    expect(run(start, { type: "deleteToLineEnd" })).toEqual({
      text: "one\ntwo \nfour",
      cursor: 8,
    });
  });

  it("joins the next line when Ctrl+K is pressed at a line end", () => {
    expect(
      run({ text: "a\nb", cursor: 1 }, { type: "deleteToLineEnd" }),
    ).toEqual({ text: "ab", cursor: 1 });
  });

  it("clamps a stale cursor instead of corrupting the text", () => {
    expect(
      run({ text: "ab", cursor: 10 }, { type: "insert", text: "c" }),
    ).toEqual({ text: "abc", cursor: 3 });
  });
});

describe("moveCursorVertically", () => {
  it("keeps the column where the target line is long enough", () => {
    const state = { text: "abcdef\nxy\n123456", cursor: 4 };
    const down = moveCursorVertically(state, 1);
    expect(down.cursor).toBe(9);
    expect(moveCursorVertically(down, 1).cursor).toBe(12);
    expect(moveCursorVertically(state, -1)).toBe(state);
  });
});

describe("prompt history", () => {
  it("walks back through prompts and restores the draft past the newest", () => {
    let history = recordPrompt(recordPrompt(EMPTY_HISTORY, "first"), "second");
    const back = stepHistory(history, "draft", -1);
    expect(back?.text).toBe("second");
    history = back!.history;
    const older = stepHistory(history, "second", -1);
    expect(older?.text).toBe("first");
    expect(stepHistory(older!.history, "first", -1)).toBeNull();
    const forward = stepHistory(older!.history, "first", 1);
    const restored = stepHistory(forward!.history, "second", 1);
    expect(restored?.text).toBe("draft");
    expect(restored?.history.index).toBeNull();
  });

  it("skips blank prompts and repeats of the last one", () => {
    const history = recordPrompt(
      recordPrompt(recordPrompt(EMPTY_HISTORY, "same"), "same"),
      "  ",
    );
    expect(history.entries).toEqual(["same"]);
  });

  it("does nothing for down arrow before walking back", () => {
    expect(stepHistory(recordPrompt(EMPTY_HISTORY, "x"), "", 1)).toBeNull();
    expect(applyEditorAction(EMPTY_EDITOR, { type: "left" })).toEqual(
      EMPTY_EDITOR,
    );
  });
});
