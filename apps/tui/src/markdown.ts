import type { List, Nodes, PhrasingContent, RootContent, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import stringWidth from "string-width";

interface Style {
  readonly color: boolean;
}

function sgr(open: number, close: number) {
  return (text: string, style: Style): string =>
    style.color && text !== "" ? `\x1b[${open}m${text}\x1b[${close}m` : text;
}

const bold = sgr(1, 22);
const italic = sgr(3, 23);
const underline = sgr(4, 24);
const strike = sgr(9, 29);
const dim = sgr(2, 22);
const cyan = sgr(36, 39);
const magenta = sgr(35, 39);

function inline(nodes: readonly PhrasingContent[], style: Style): string {
  return nodes.map((node) => phrasing(node, style)).join("");
}

function phrasing(node: PhrasingContent, style: Style): string {
  switch (node.type) {
    case "text":
      return node.value;
    case "strong":
      return bold(inline(node.children, style), style);
    case "emphasis":
      return italic(inline(node.children, style), style);
    case "delete":
      return strike(inline(node.children, style), style);
    case "inlineCode":
      return cyan(node.value, style);
    case "break":
      return "\n";
    case "link": {
      const label = inline(node.children, style);
      const plainLabel = label.replace(/\x1b\[[0-9;]*m/g, "");
      return plainLabel === node.url || plainLabel === ""
        ? underline(node.url, style)
        : `${underline(label, style)} ${dim(`(${node.url})`, style)}`;
    }
    case "image":
      return dim(`[image: ${node.alt || node.url}]`, style);
    case "html":
      return node.value;
    case "footnoteReference":
      return dim(`[^${node.identifier}]`, style);
    case "linkReference":
    case "imageReference":
      return inline("children" in node ? node.children : [], style);
  }
}

function indent(text: string, first: string, rest: string): string {
  return text
    .split("\n")
    .map((line, index) => (index === 0 ? first : rest) + line)
    .join("\n");
}

function list(node: List, style: Style): string {
  const start = node.start ?? 1;
  const markers = node.children.map((_, index) =>
    node.ordered ? `${start + index}.` : "•",
  );
  const width = Math.max(...markers.map((marker) => marker.length));
  return node.children
    .map((item, index) => {
      const check =
        item.checked === true ? "[x] " : item.checked === false ? "[ ] " : "";
      const body = blocks(item.children, style, item.spread ? "\n\n" : "\n");
      const marker = `${(markers[index] ?? "•").padEnd(width)} `;
      return indent(
        check + body,
        dim(marker, style),
        " ".repeat(marker.length),
      );
    })
    .join(node.spread ? "\n\n" : "\n");
}

function table(node: Table, style: Style): string {
  const rows = node.children.map((row) =>
    row.children.map((cell) => inline(cell.children, style)),
  );
  const columns = Math.max(...rows.map((row) => row.length));
  const widths = Array.from({ length: columns }, (_, column) =>
    Math.max(...rows.map((row) => stringWidth(row[column] ?? ""))),
  );
  const pad = (text: string, column: number): string => {
    const gap = (widths[column] ?? 0) - stringWidth(text);
    const align = node.align?.[column];
    if (align === "right") return " ".repeat(gap) + text;
    if (align === "center") {
      const left = Math.floor(gap / 2);
      return " ".repeat(left) + text + " ".repeat(gap - left);
    }
    return text + " ".repeat(gap);
  };
  const line = (row: readonly string[]): string =>
    widths
      .map((_, column) => pad(row[column] ?? "", column))
      .join(dim(" │ ", style));
  const [header = [], ...body] = rows;
  return [
    line(header.map((cell) => bold(cell, style))),
    dim(widths.map((width) => "─".repeat(width)).join("─┼─"), style),
    ...body.map(line),
  ].join("\n");
}

function block(node: RootContent, style: Style): string {
  switch (node.type) {
    case "paragraph":
      return inline(node.children, style);
    case "heading": {
      const text = bold(inline(node.children, style), style);
      return node.depth <= 2 ? underline(text, style) : text;
    }
    case "code": {
      const label = node.lang ? `${dim(node.lang, style)}\n` : "";
      return (
        label +
        node.value
          .split("\n")
          .map((line) => `  ${magenta(line, style)}`)
          .join("\n")
      );
    }
    case "blockquote":
      return indent(
        blocks(node.children, style),
        dim("│ ", style),
        dim("│ ", style),
      );
    case "list":
      return list(node, style);
    case "table":
      return table(node, style);
    case "thematicBreak":
      return dim("─".repeat(40), style);
    case "html":
      return node.value;
    case "definition":
    case "footnoteDefinition":
    case "yaml":
      return "";
    default:
      return "children" in node
        ? blocks(node.children as RootContent[], style)
        : "value" in node && typeof node.value === "string"
          ? node.value
          : "";
  }
}

function blocks(
  nodes: readonly RootContent[] | readonly Nodes[],
  style: Style,
  separator = "\n\n",
): string {
  return (nodes as readonly RootContent[])
    .map((node) => block(node, style))
    .filter((text) => text !== "")
    .join(separator);
}

export function renderMarkdown(source: string, options: Style): string {
  const tree = fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  return blocks(tree.children, options);
}
