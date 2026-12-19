// Markdown (a card's description) as styled lines, the way comments are drawn (docs/tui-theme.md, "Card comments"):
// bold, italic, strike, links underlined, inline code and code blocks dim, list items after a dim `•`, `1.`, `☑` or
// `☐` (indented by level), headers bold, quotes after a dim `│`, tables in columns. Parsed by Bun's own parser
// (Bun.markdown), walked through the element tree its react() gives, which needs no React.
//
// The text is untrusted: every piece goes through plain(). Lines aren't wrapped here: wrapSegs does that, given
// contOf(line), the prefix its wrapped rows start with (a list item's indent, a quote's bar).
import { dimSeg, plain, type Seg, width } from "./text.ts";
import { theme } from "./theme.ts";

export type MarkdownOptions = {
  // The room a line has, for rules and tables.
  width: number;
  // The rows an image is shown as; by default a dim `[image]` and its name.
  image?: (src: string, alt: string) => Seg[][];
};

type El = { type: unknown; props: Record<string, unknown> };
type Style = Omit<Seg, "text">;

const INLINE = new Set(["strong", "em", "code", "a", "del", "u", "img", "br", "math"]);
const conts = new WeakMap<Seg[], Seg[]>();

/** What a line from markdownRows (or hang) starts its wrapped rows with (empty for none). */
export const contOf = (line: Seg[]): Seg[] => conts.get(line) ?? [];
/** `line`, its wrapped rows starting with `cont` (contOf). */
export const hang = (line: Seg[], cont: Seg[]): Seg[] => (conts.set(line, cont), line);

const isEl = (n: unknown): n is El => !!n && typeof n === "object" && "props" in n && "type" in n;
const kids = (n: El): unknown[] => {
  const c = n.props.children;
  return c === undefined || c === null || c === false ? [] : Array.isArray(c) ? c.flat(Infinity) : [c];
};
const isInline = (n: unknown) => typeof n === "string" || (isEl(n) && typeof n.type === "string" && INLINE.has(n.type));
const spaces = (n: number): Seg => ({ text: " ".repeat(n) });
// Text of a node, unstyled (an image's alt, a table cell's width).
const textOf = (n: unknown): string => (typeof n === "string" ? n : isEl(n) ? kids(n).map(textOf).join("") : "");

export function markdownRows(md: string, o: MarkdownOptions): Seg[][] {
  const out: Seg[][] = [];
  const push = (first: Seg[], rest: Seg[], body: Seg[]) => {
    const line = [...first, ...body];
    if (rest.length) conts.set(line, rest);
    out.push(line);
  };
  const image = o.image ?? ((_src: string, alt: string): Seg[][] => [[dimSeg("[image] "), { text: plain(alt || "image") }]]);

  // Inline nodes as lines (a "\n" or <br> starts one), with the images found in them.
  const inline = (nodes: unknown[], style: Style, lines: Seg[][], images: { src: string; alt: string }[]) => {
    for (const n of nodes) {
      if (typeof n === "string") {
        n.split("\n").forEach((part, i) => {
          if (i) lines.push([]);
          if (part) lines.at(-1)!.push({ ...style, text: plain(part) });
        });
        continue;
      }
      if (!isEl(n)) continue;
      switch (n.type) {
        case "br":
          lines.push([]);
          break;
        case "img":
          images.push({ src: String(n.props.src ?? ""), alt: textOf(n) || String(n.props.alt ?? n.props.title ?? "") });
          break;
        case "strong":
          inline(kids(n), { ...style, bold: true }, lines, images);
          break;
        case "em":
          inline(kids(n), { ...style, italic: true }, lines, images);
          break;
        case "del":
          inline(kids(n), { ...style, strike: true }, lines, images);
          break;
        case "u":
        case "a":
          inline(kids(n), { ...style, underline: true }, lines, images);
          break;
        case "code":
          inline(kids(n), { ...style, fg: theme.dim }, lines, images);
          break;
        default:
          inline(kids(n), style, lines, images);
      }
    }
  };

  const paragraph = (nodes: unknown[], first: Seg[], rest: Seg[], style: Style = {}) => {
    const lines: Seg[][] = [[]];
    const images: { src: string; alt: string }[] = [];
    inline(nodes, style, lines, images);
    // Edges trimmed: a tight list item's text keeps the spaces around it.
    while (lines.length > 1 && !lines.at(-1)!.some((s) => s.text.trim())) lines.pop();
    const shown = lines.some((l) => l.some((s) => s.text.trim()));
    if (shown) {
      lines.forEach((l, i) => {
        if (l[0]) l[0] = { ...l[0], text: l[0].text.trimStart() };
        if (l.length) l[l.length - 1] = { ...l.at(-1)!, text: l.at(-1)!.text.trimEnd() };
        push(i ? rest : first, rest, l);
      });
    }
    // An image is drawn under the text it's in, as its own rows (without the prefix: they may be a picture's).
    for (const m of images) out.push(...image(m.src, m.alt));
  };

  const blank = (rest: Seg[]) => {
    if (out.length && out.at(-1)!.length) out.push(rest.filter((s) => s.text.trim()).length ? [...rest] : []);
  };

  // A container's children: blocks, and runs of inline nodes as paragraphs. `spaced`: a blank line between blocks.
  const container = (nodes: unknown[], first: Seg[], rest: Seg[], spaced: boolean) => {
    let started = false;
    let run: unknown[] = [];
    const flush = () => {
      if (!run.some((n) => (typeof n === "string" ? n.trim() : true))) {
        run = [];
        return;
      }
      if (started && spaced) blank(rest);
      paragraph(run, started ? rest : first, rest);
      started = true;
      run = [];
    };
    for (const n of nodes) {
      if (isInline(n)) {
        run.push(n);
        continue;
      }
      flush();
      if (!isEl(n)) continue;
      if (started && spaced) blank(rest);
      block(n, started ? rest : first, rest);
      started = true;
    }
    flush();
  };

  const block = (n: El, first: Seg[], rest: Seg[]) => {
    const room = Math.max(4, o.width - width(rest));
    const type = String(n.type);
    if (/^h[1-6]$/.test(type)) return paragraph(kids(n), first, rest, { bold: true, underline: type === "h1" || undefined });
    switch (type) {
      case "p":
        return paragraph(kids(n), first, rest);
      case "ul":
      case "ol": {
        const start = Number(n.props.start ?? 1);
        const items = kids(n).filter(isEl);
        const marks = items.map((li, i) =>
          li.props.checked === true ? "☑ " : li.props.checked === false ? "☐ " : type === "ol" ? `${start + i}. ` : "• ",
        );
        const w = Math.max(...marks.map((m) => Bun.stringWidth(m)));
        items.forEach((li, i) => {
          const mark = dimSeg(marks[i]!.padStart(type === "ol" ? w : 0));
          container(kids(li), [...(i ? rest : first), mark], [...rest, spaces(Bun.stringWidth(mark.text))], false);
        });
        return;
      }
      case "blockquote": {
        const bar = dimSeg("│ ");
        return container(kids(n), [...first, bar], [...rest, bar], true);
      }
      case "pre": {
        const code = kids(n).map(textOf).join("").replace(/\n$/, "");
        code.split("\n").forEach((l, i) => push(i ? rest : first, rest, [dimSeg(plain(`  ${l}`))]));
        return;
      }
      case "hr":
        return push(first, rest, [dimSeg("─".repeat(Math.min(room, 40)))]);
      case "table":
        return table(n, first, rest);
      default:
        // Raw HTML and anything else: its text.
        return container(kids(n), first, rest, false);
    }
  };

  // Columns as wide as their widest cell, two spaces apart; the header bold over a dim rule.
  const table = (n: El, first: Seg[], rest: Seg[]) => {
    const rows: { head: boolean; cells: Seg[][] }[] = [];
    const walk = (x: unknown, head: boolean) => {
      if (!isEl(x)) return;
      if (x.type === "tr") {
        rows.push({
          head,
          cells: kids(x)
            .filter(isEl)
            .map((c) => {
              const lines: Seg[][] = [[]];
              inline(kids(c), head || c.type === "th" ? { bold: true } : {}, lines, []);
              return lines.flatMap((l, i) => (i ? [{ text: " " }, ...l] : l));
            }),
        });
        return;
      }
      for (const k of kids(x)) walk(k, head || x.type === "thead");
    };
    walk(n, false);
    const cols = Math.max(0, ...rows.map((r) => r.cells.length));
    const widths = Array.from({ length: cols }, (_, c) => Math.max(1, ...rows.map((r) => width(r.cells[c] ?? []))));
    rows.forEach((r, i) => {
      const line: Seg[] = [];
      r.cells.forEach((c, j) => {
        if (j) line.push(spaces(2));
        line.push(...c, ...(j < r.cells.length - 1 ? [spaces(widths[j]! - width(c))] : []));
      });
      push(i ? rest : first, rest, line);
      if (r.head && !rows[i + 1]?.head) push(rest, rest, [dimSeg(widths.map((w) => "─".repeat(w)).join("  "))]);
    });
  };

  const tree = Bun.markdown.react(md, undefined, { tables: true, strikethrough: true, tasklists: true, hardSoftBreaks: true, underline: true }) as unknown;
  container(isEl(tree) ? kids(tree) : [], [], [], true);
  while (out.length && !out.at(-1)!.length) out.pop();
  return out;
}
