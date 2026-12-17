import { describe, expect, it } from "vitest";
import { parseSlashCommand, unescapePrompt } from "../src/slash-commands.js";
import { sliceViewport, wrapToRows } from "../src/viewport.js";

describe("wrapToRows", () => {
  it("wraps long lines and keeps blank lines", () => {
    expect(wrapToRows("abcdefgh\n\nxy", 3)).toEqual([
      "abc",
      "def",
      "gh",
      "",
      "xy",
    ]);
  });

  it("does not count colour codes as columns", () => {
    const rows = wrapToRows("\u001b[31mabcd\u001b[39m", 4);
    expect(rows).toHaveLength(1);
  });
});

describe("sliceViewport", () => {
  const rows = ["1", "2", "3", "4", "5"];

  it("follows the bottom at offset 0", () => {
    expect(sliceViewport(rows, 2, 0)).toEqual({
      rows: ["4", "5"],
      offset: 0,
      above: 3,
    });
  });

  it("clamps scrolling to the top", () => {
    expect(sliceViewport(rows, 2, 99)).toEqual({
      rows: ["1", "2"],
      offset: 3,
      above: 0,
    });
  });

  it("shows everything when it fits", () => {
    expect(sliceViewport(rows, 10, 4)).toEqual({ rows, offset: 0, above: 0 });
  });
});

describe("parseSlashCommand", () => {
  it("treats plain text and // as prompts", () => {
    expect(parseSlashCommand("fix the build")).toEqual({ kind: "prompt" });
    expect(parseSlashCommand("//etc/hosts is wrong")).toEqual({
      kind: "prompt",
    });
    expect(unescapePrompt("//etc/hosts is wrong")).toBe("/etc/hosts is wrong");
    expect(unescapePrompt("a // b")).toBe("a // b");
  });

  it("parses commands with arguments", () => {
    expect(parseSlashCommand("/move sabar-dev-box /home/ubuntu/x")).toEqual({
      kind: "command",
      command: {
        name: "move",
        machine: "sabar-dev-box",
        path: "/home/ubuntu/x",
      },
    });
    expect(parseSlashCommand(" /OPEN thr_1 ")).toEqual({
      kind: "command",
      command: { name: "open", threadId: "thr_1" },
    });
    expect(parseSlashCommand("/quit")).toEqual({
      kind: "command",
      command: { name: "exit" },
    });
  });

  it("reports missing and extra arguments and unknown commands", () => {
    expect(parseSlashCommand("/move")).toEqual({
      kind: "error",
      message: "Usage: /move <machine> [path]",
    });
    expect(parseSlashCommand("/stop now")).toEqual({
      kind: "error",
      message: "Usage: /stop",
    });
    expect(parseSlashCommand("/frobnicate")).toMatchObject({ kind: "error" });
  });
});
