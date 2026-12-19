// A split bar with its legend, like GitHub's languages bar (docs/tui-theme.md "Split bars"): one row of `━` cut into
// parts as wide as their share, each in its own colour, then a legend of `● name value share`, packed into rows.
import type { RGBA } from "@opentui/core";
import { dimSeg, type Seg } from "./text.ts";
import { theme } from "./theme.ts";

export type Part = { label: string; value: number; color: RGBA; /** After the label, dim: an amount. */ note?: string; /** Shown in the legend, not the bar. */ legendOnly?: boolean };

const BAR = "━";

/** Cells for each value, `width` in all, by largest remainder; a value above 0 gets a cell at least, while there's one. */
export function cells(values: number[], width: number): number[] {
  const total = values.reduce((a, b) => a + Math.max(0, b), 0);
  if (total <= 0 || width <= 0) return values.map(() => 0);
  const exact = values.map((v) => (Math.max(0, v) / total) * width);
  const out = exact.map(Math.floor);
  let left = width - out.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => [e - Math.floor(e), i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) if (left > 0 && values[i]! > 0) (out[i]!++, left--);
  // A part too small for a cell takes one from the widest.
  for (let i = 0; i < out.length; i++) {
    if (values[i]! <= 0 || out[i]! > 0) continue;
    const widest = out.indexOf(Math.max(...out));
    if (out[widest]! > 1) (out[widest]!--, out[i] = 1);
  }
  return out;
}

/** The bar: the parts against `of` (their sum when it's less), what's left of `of` as a faint track. */
export function splitBar(parts: Part[], width: number, of?: number): Seg[] {
  const shown = parts.filter((p) => !p.legendOnly);
  const sum = shown.reduce((a, p) => a + Math.max(0, p.value), 0);
  const rest = Math.max(0, (of ?? sum) - sum);
  const n = cells([...shown.map((p) => p.value), rest], width);
  const segs: Seg[] = shown.flatMap((p, i) => (n[i] ? [{ text: BAR.repeat(n[i]!), fg: p.color }] : []));
  if (n.at(-1)) segs.push({ text: BAR.repeat(n.at(-1)!), fg: theme.quiet });
  return segs;
}

/** `● name note share`, the share of the parts' sum (or of `of`), packed into rows of at most `width`. */
export function legend(parts: Part[], width: number, of?: number): Seg[][] {
  const sum = of ?? parts.reduce((a, p) => a + Math.max(0, p.value), 0);
  const pct = (v: number) => {
    const x = sum > 0 ? (v / sum) * 100 : 0;
    return `${x >= 10 || x === 0 ? Math.round(x) : x.toFixed(1).replace(/\.0$/, "")}%`;
  };
  const items: Seg[][] = parts.map((p) => [
    { text: "● ", fg: p.color },
    { text: p.label, bold: true },
    dimSeg(`${p.note ? ` ${p.note}` : ""}${p.value > 0 || !p.note ? ` ${pct(p.value)}` : ""}`),
  ]);
  const rows: Seg[][] = [[]];
  let used = 0;
  for (const it of items) {
    const w = it.reduce((a, s) => a + Bun.stringWidth(s.text), 0);
    if (used && used + 2 + w > width) (rows.push([]), (used = 0));
    if (used) (rows.at(-1)!.push({ text: "  " }), (used += 2));
    rows.at(-1)!.push(...it);
    used += w;
  }
  return rows;
}
