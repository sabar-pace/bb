import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/markdown.js";

const plain = (source: string) => renderMarkdown(source, { color: false });
const colored = (source: string) => renderMarkdown(source, { color: true });

describe("renderMarkdown", () => {
  it("drops emphasis markers and styles the text", () => {
    expect(plain("a **bold** and *soft* `code` ~~gone~~")).toBe(
      "a bold and soft code gone",
    );
    expect(colored("**bold**")).toBe("\x1b[1mbold\x1b[22m");
    expect(colored("`x`")).toBe("\x1b[36mx\x1b[39m");
  });

  it("renders headings, paragraphs and rules as blocks", () => {
    expect(plain("# Title\n\nFirst.\n\n---\n\nSecond.")).toBe(
      `Title\n\nFirst.\n\n${"─".repeat(40)}\n\nSecond.`,
    );
  });

  it("bullets and numbers lists, nesting under their item", () => {
    expect(plain("- one\n- two\n  - inner\n")).toBe("• one\n• two\n  • inner");
    expect(plain("3. c\n4. d\n- [x] done\n")).toContain("3. c\n4. d");
    expect(plain("- [x] done\n- [ ] todo\n")).toBe("• [x] done\n• [ ] todo");
  });

  it("indents code blocks and keeps their text verbatim", () => {
    expect(plain("```ts\nconst a = **b**;\n```")).toBe(
      "ts\n  const a = **b**;",
    );
  });

  it("aligns table columns", () => {
    expect(plain("| a | long |\n|---|---:|\n| xx | 1 |\n")).toBe(
      ["a  │ long", "───┼─────", "xx │    1"].join("\n"),
    );
  });

  it("shows a link's address after its label unless they match", () => {
    expect(plain("[docs](https://x.dev) and https://y.dev")).toBe(
      "docs (https://x.dev) and https://y.dev",
    );
  });

  it("quotes block quotes and leaves unfinished markup as typed", () => {
    expect(plain("> careful\n> here")).toBe("│ careful\n│ here");
    expect(plain("streaming **par")).toBe("streaming **par");
  });
});
