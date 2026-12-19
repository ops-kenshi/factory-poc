// Styled text pieces (docs/tui-theme.md). A Seg is one run of text in one style. A line of Segs becomes a
// StyledText for a TextRenderable, or is drawn straight onto a buffer (panel borders, list rows).
import { type OptimizedBuffer, RGBA, StyledText, TextAttributes, type TextChunk } from "@opentui/core";
import { theme } from "./theme.ts";

export type Seg = { text: string; fg?: RGBA; bg?: RGBA; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean; strike?: boolean };

export const seg = (text: string, style: Omit<Seg, "text"> = {}): Seg => ({ text, ...style });
export const dimSeg = (text: string): Seg => ({ text, fg: theme.dim });
export const boldSeg = (text: string, fg?: RGBA): Seg => ({ text, fg, bold: true });

export const attrs = (s: Seg) =>
  (s.bold ? TextAttributes.BOLD : 0) |
  (s.dim ? TextAttributes.DIM : 0) |
  (s.italic ? TextAttributes.ITALIC : 0) |
  (s.underline ? TextAttributes.UNDERLINE : 0) |
  (s.strike ? TextAttributes.STRIKETHROUGH : 0);

/** Untrusted text (machine output, Claude's text, titles from a client) goes in as plain text: control
 * characters and escape sequences are shown as `�`, never interpreted. */
export function plain(text: string): string {
  // Keep \n and \t; drop the rest of C0, DEL and C1 (which covers ESC and CSI).
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "�");
}

export function styled(...lines: Seg[][]): StyledText {
  const chunks: TextChunk[] = [];
  lines.forEach((line, i) => {
    if (i > 0) chunks.push({ __isChunk: true, text: "\n" });
    for (const s of line) chunks.push({ __isChunk: true, text: s.text, fg: s.fg, bg: s.bg, attributes: attrs(s) || undefined });
  });
  return new StyledText(chunks);
}

export const width = (segs: Seg[]) => segs.reduce((n, s) => n + Bun.stringWidth(s.text), 0);

/** Draws segs from x, cut at maxX (exclusive). Returns the x after the last cell drawn. */
export function drawSegs(buf: OptimizedBuffer, segs: Seg[], x: number, y: number, maxX: number, bg?: RGBA): number {
  for (const s of segs) {
    if (x >= maxX) break;
    let text = s.text;
    const room = maxX - x;
    if (Bun.stringWidth(text) > room) text = cut(text, room);
    // A cell drawn with no background keeps what's under it for a space, so spaces get the terminal's own.
    buf.drawText(text, x, y, s.fg ?? theme.fg, s.bg ?? bg ?? theme.bg, attrs(s));
    x += Bun.stringWidth(text);
  }
  return x;
}

/** Cuts text to `n` cells, ending in `…` when anything was cut. */
// Word-wraps one line of segments to rows of at most `width` columns, keeping each segment's style. A word longer
// than a row is split. Spaces at a break are dropped; the line's own leading indent is kept. `cont`: what each
// wrapped row starts with (a list item's indent, a quote's bar), left out when it would take half the row.
export function wrapSegs(line: Seg[], width: number, cont: Seg[] = []): Seg[][] {
  const contW = cont.reduce((n, s) => n + Bun.stringWidth(s.text), 0);
  if (contW * 2 > width) cont = [];
  const rows: Seg[][] = [[]];
  let used = 0;
  // A wrapped row with nothing on it yet but `cont`.
  let fresh = false;
  const put = (s: Seg, text: string) => {
    rows.at(-1)!.push({ ...s, text });
    used += Bun.stringWidth(text);
    fresh = false;
  };
  const newRow = () => {
    rows.push(cont.map((s) => ({ ...s })));
    used = cont.length ? contW : 0;
    fresh = true;
  };
  for (const s of line) {
    for (const part of s.text.split(/(\s+)/)) {
      if (!part) continue;
      const w = Bun.stringWidth(part);
      if (/^\s+$/.test(part)) {
        if (fresh) continue;
        if (used + w > width) newRow();
        else put(s, part);
        continue;
      }
      // A word that fits on a row of its own starts one; a longer one is split from where it is.
      if (!fresh && used > 0 && used + w > width && w <= width - (cont.length ? contW : 0)) newRow();
      let rest = part;
      while (Bun.stringWidth(rest) > width - used) {
        let head = "";
        for (const ch of rest) {
          if (Bun.stringWidth(head + ch) > width - used) break;
          head += ch;
        }
        // Not even one character fits: on a row of its own it goes in anyway, so this always ends.
        if (!head && (fresh || used === 0)) head = [...rest][0]!;
        else if (!head) {
          newRow();
          continue;
        }
        put(s, head);
        rest = rest.slice(head.length);
        newRow();
      }
      if (rest) put(s, rest);
    }
  }
  if (fresh && rows.length > 1) rows.pop();
  // A space that fit before a word that didn't is left at a row's end: drop it.
  for (const row of rows) while (row.length > 1 && /^\s+$/.test(row.at(-1)!.text)) row.pop();
  return rows;
}

export function cut(text: string, n: number): string {
  if (n <= 0) return "";
  if (Bun.stringWidth(text) <= n) return text;
  let out = "";
  for (const ch of text) {
    if (Bun.stringWidth(out + ch) > n - 1) break;
    out += ch;
  }
  return out + "…";
}

/** A state pill: the label in bold black on the state's colour, with rounded ends when a Nerd Font is on. */
export function pill(label: string, color: RGBA): Seg[] {
  const body: Seg = { text: ` ${label} `, fg: theme.black, bg: color, bold: true };
  if (!theme.nerdFont) return [body];
  return [{ text: "", fg: color }, { text: label, fg: theme.black, bg: color, bold: true }, { text: "", fg: color }];
}

/** `text` (already plain) with the letters at `at` marked as a search's matches: bold black on yellow. */
export function marked(text: string, at: number[], style: Omit<Seg, "text"> = {}): Seg[] {
  const hits = new Set(at);
  const out: Seg[] = [];
  let was: boolean | null = null;
  let i = 0;
  for (const ch of text) {
    const hit = hits.has(i);
    if (hit === was) out.at(-1)!.text += ch;
    else out.push(hit ? { text: ch, fg: theme.black, bg: theme.yellow, bold: true } : { ...style, text: ch });
    was = hit;
    i += ch.length;
  }
  return out;
}

/** A toggle badge: no ON/off word, the background is the state. */
export function badge(name: string, state: "on" | "off" | "wanted"): Seg {
  if (state === "off") return { text: ` ${name} `, fg: theme.dim };
  return { text: ` ${name} `, fg: theme.black, bg: state === "on" ? theme.lime : theme.waiting, bold: true };
}

/** `j/k move · enter open`: keys dim, joined by ` · `. One without a key is left out. */
export const keys = (...pairs: [string, string][]): Seg[] => [dimSeg(pairs.filter(([k]) => k).map(([k, what]) => `${k} ${what}`).join(" · "))];

// ---------- the time column and marks (docs/tui-theme.md "Lists") ----------

export function shortDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}hr`;
  return `${Math.floor(s / 86400)}d`;
}

/** Running: elapsed, green under 1 min, yellow under 10, red after. Finished: how long it took, dim. */
export function timeCell(state: "running" | "finished" | "not-run" | "blocked", ms = 0): Seg {
  if (state === "not-run") return { text: "--", fg: theme.pending };
  if (state === "blocked") return { text: "--", fg: theme.dim };
  const text = shortDuration(ms);
  if (state === "finished") return { text, fg: theme.dim };
  return { text, fg: ms < 60_000 ? theme.focus : ms < 600_000 ? theme.yellow : theme.failure };
}

const SPIN = ["|", "/", "-", "\\"];

export type Mark = "running" | "waiting" | "done" | "failed" | "blocked" | "gone" | "approved" | "pending";

export function markSeg(m: Mark, tick = 0): Seg {
  switch (m) {
    case "running": return { text: SPIN[tick % SPIN.length]!, fg: theme.cyan };
    case "waiting": return { text: "?", fg: theme.waiting, bold: true };
    case "done": return { text: "✓", fg: theme.focus, bold: true };
    case "failed": return { text: "✗", fg: theme.failure, bold: true };
    case "blocked": return { text: "⊘", fg: theme.blocked };
    case "gone": return { text: "–", fg: theme.dim };
    case "approved": return { text: "•", fg: theme.cyan };
    case "pending": return { text: "·", fg: theme.dim };
  }
}

/** Pill colours by state (docs/tui-theme.md "Detail headers"). */
export const pillColor = (s: "pending" | "running" | "waiting" | "done" | "failed" | "blocked" | "gone") =>
  ({ pending: theme.pending, running: theme.running, waiting: theme.waiting, done: theme.focus, failed: theme.failure, blocked: theme.blocked, gone: theme.gone })[s];
