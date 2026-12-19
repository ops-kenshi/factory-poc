// A line with terminal colour codes (SGR, as the pane formatter writes them) as styled text, in the theme's colours:
// red is failure, green the focus green, yellow amber, and so on (docs/tui-theme.md "Palette"). Backgrounds, 256 and
// true colours are left out; other escape sequences are dropped.
import type { RGBA } from "@opentui/core";
import type { Seg } from "./text.ts";
import { theme } from "./theme.ts";

const COLORS: (() => RGBA | undefined)[] = [
  () => theme.gone, // black
  () => theme.failure, // red
  () => theme.focus, // green
  () => theme.waiting, // yellow
  () => theme.blue, // blue
  () => theme.series[2], // magenta
  () => theme.cyan, // cyan
  () => undefined, // white: the text's own colour
];

type Style = { fg?: RGBA; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean };

function apply(style: Style, codes: number[]): Style {
  const s = { ...style };
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!;
    if (c === 0) Object.keys(s).forEach((k) => delete s[k as keyof Style]);
    else if (c === 1) s.bold = true;
    else if (c === 2) s.dim = true;
    else if (c === 3) s.italic = true;
    else if (c === 4) s.underline = true;
    else if (c === 22) s.bold = s.dim = false;
    else if (c === 23) s.italic = false;
    else if (c === 24) s.underline = false;
    else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) s.fg = c === 90 ? theme.dim : COLORS[c % 10]!();
    else if (c === 39) delete s.fg;
    // 256 and true colours (and their backgrounds): their arguments are skipped.
    else if (c === 38 || c === 48) i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
  }
  return s;
}

/** The line's text as segments, each with its style. */
export function ansiSegs(line: string): Seg[] {
  const out: Seg[] = [];
  let style: Style = {};
  const re = /\x1b\[([0-9;]*)([A-Za-z])/g;
  let at = 0;
  const push = (text: string) => {
    if (!text) return;
    const fg = style.fg ?? (style.dim ? theme.dim : undefined);
    out.push({ text, ...(fg ? { fg } : {}), ...(style.bold ? { bold: true } : {}), ...(style.italic ? { italic: true } : {}), ...(style.underline ? { underline: true } : {}) });
  };
  for (let m = re.exec(line); m; m = re.exec(line)) {
    push(line.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[2] === "m") style = apply(style, m[1] ? m[1].split(";").map(Number) : [0]);
  }
  push(line.slice(at).replace(/\x1b[^a-zA-Z]*[a-zA-Z]?/g, ""));
  return out;
}
