// The comment Delivery leaves on each of a work's cards: the PR, then (when the work has more than one card) the other
// cards it was done with, then the budget its cards name split by card, and what it cost split by stage, each a coloured
// bar and its legend as the TUI draws them.
// The first line is the one it always was: Delivery knows its own comment on a card by the PR's link in it.
import type { ClickUpCommentBlock } from "@factory/clickup";
import { AGENT_JOB_TYPES, type Card, dollars, type Job, type Run, type Work } from "@factory/core";

const STAGES: Record<string, string> = { planning: "Planning", development: "Development", testing: "Testing", learn: "Learning" };
const ORDER = ["planning", "development", "testing", "learn"];
// ClickUp's text colours (color-class), as near as it has to the TUI's split bars (tui-kit theme.series): each stage in
// its colour there, and the cards that name a budget in the series' order (ClickUp has no cyan, so it's left out).
const STAGE_COLOUR: Record<string, string> = { planning: "blue", development: "yellow", testing: "purple", learn: "green" };
const CARD_COLOURS = ["blue", "yellow", "purple", "pink", "green", "orange", "grey"];
const REST = "grey";
/** The bar's width in `━`. A ClickUp comment box's row is about 460px: 53 `-` (about 9px each) or 33 `━` (about
 * 14px, from a fallback font), as measured on a posted comment. One less, so it never wraps. */
export const BAR_WIDTH = 32;
const BAR = "━";

const pct = (part: number, of: number) => {
  const p = (part / of) * 100;
  return `${p >= 10 || p === 0 ? Math.round(p) : p.toFixed(1)}%`;
};
const cardLabel = (id: string, card: Card | null) => [`[${card?.customId ?? id}]`, card?.name].filter(Boolean).join(" ");

const NL: ClickUpCommentBlock = { text: "\n", attributes: {} };
const coloured = (text: string, colour: string): ClickUpCommentBlock => ({ text, attributes: { "color-class": colour } });
// A bold name, then what follows it on the line, as the TUI's `Budget  $15 · from its 3 cards`.
const heading = (name: string, value: string, rest = ""): ClickUpCommentBlock[] => [
  { text: name, attributes: { bold: true } },
  { text: "  " },
  { text: value, attributes: { bold: true } },
  ...(rest ? [{ text: ` · ${rest}` }] : []),
  NL,
];

/** `amount` and `share` are the legend's columns after the label: `$2.90`, `39%`. */
type Part = { label: string; usd: number; colour: string; amount: string; share?: string; /** The label links here. */ link?: string };
/** Cells of a bar `width` wide for each value: largest remainders, and a part with a value never under one cell. */
export function cellsOf(values: number[], width: number): number[] {
  const total = values.reduce((a, v) => a + v, 0);
  if (total <= 0) return values.map(() => 0);
  const exact = values.map((v) => (v / total) * width);
  const out = exact.map((x, i) => (values[i]! > 0 ? Math.max(1, Math.floor(x)) : 0));
  let left = width - out.reduce((a, n) => a + n, 0);
  const order = exact.map((x, i) => i).sort((a, b) => exact[b]! - Math.floor(exact[b]!) - (exact[a]! - Math.floor(exact[a]!)));
  for (let k = 0; left > 0; k++) {
    const i = order[k % order.length]!;
    if (values[i]! > 0) {
      out[i]!++;
      left--;
    }
  }
  // A part raised to one cell may leave it a cell over: taken from the widest.
  while (left < 0) {
    const i = out.indexOf(Math.max(...out));
    out[i]!--;
    left++;
  }
  return out;
}
// The split bar: a line of `━`, each part in its colour.
const bar = (parts: Part[]): ClickUpCommentBlock[] => {
  const cells = cellsOf(parts.map((p) => p.usd), BAR_WIDTH);
  return [...parts.flatMap((p, i) => (cells[i] ? [coloured(BAR.repeat(cells[i]!), p.colour)] : [])), NL];
};
// A table, as ClickUp keeps one in a comment: a `table-embed` block of row and column ids, and its cells by
// "row:column" (from 1), each a short Quill delta ending in a newline. ClickUp adds the block ids itself.
type Piece = { insert: string; attributes?: Record<string, unknown> };
/** `widths`: each column's width in px. `name`: unique in the comment, for the row and column ids. */
export function table(name: string, widths: number[], rows: Piece[][][]): ClickUpCommentBlock[] {
  const cells: Record<string, unknown> = {};
  rows.forEach((row, r) =>
    widths.forEach((_, c) => {
      cells[`${r + 1}:${c + 1}`] = { content: [...(row[c] ?? []), { insert: "\n" }], attributes: { colspan: "1", rowspan: "1" } };
    }),
  );
  return [
    {
      type: "table-embed",
      "table-embed": {
        rows: rows.map((_, r) => ({ insert: { id: `row-${name}${r + 1}` } })),
        columns: widths.map((w, c) => ({ insert: { id: `column-${name}${c + 1}` }, attributes: { width: String(w) } })),
        cells,
      },
    },
    NL,
  ];
}
// The legend, a table with a part a row: the dot in its colour and the label (a link for a sibling card), the amount,
// and its share. A table, so the amounts and shares line up though ClickUp's font isn't monospace.
const LEGEND_WIDTHS = [180, 90, 70];
const legend = (name: string, parts: Part[]): ClickUpCommentBlock[] =>
  table(
    name,
    LEGEND_WIDTHS,
    parts.map((p) => [
      [{ insert: "●", attributes: { "color-class": p.colour } }, { insert: " " }, p.link ? { insert: p.label, attributes: { link: p.link } } : { insert: p.label }],
      [{ insert: p.amount }],
      p.share ? [{ insert: p.share }] : [],
    ]),
  );

export type DeliveryCommentInput = {
  work: Work;
  /** The comment's first line: the PR, and what it's built on. */
  head: string;
  /** The card it's for. */
  cardId: string;
  card: (id: string) => Card | null;
  /** The work's jobs, each with its runs. */
  jobs: (Job & { runs: Run[] })[];
};

/** Laid out as the TUI's money section ("Split bars" in docs/tui-theme.md): the budget, a bar split by card and its
 * legend; then the cost, a bar of the budget split by stage with what's left grey, and its legend. */
export function deliveryComment(o: DeliveryCommentInput): ClickUpCommentBlock[] {
  const { work } = o;
  const out: ClickUpCommentBlock[] = [{ text: o.head }, NL];

  // The other cards it was done with.
  const siblings = work.cards.filter((c) => c.cardId !== o.cardId);
  if (siblings.length) {
    out.push(NL, { text: `Sibling cards (also in WO-${work.number})`, attributes: { bold: true } }, NL);
    for (const wc of siblings) {
      const c = o.card(wc.cardId);
      out.push({ text: [cardLabel(wc.cardId, c), wc.part ? ` (part: ${wc.part})` : "", c?.url ? `: ${c.url}` : ""].join("") }, { text: "\n", attributes: { list: { list: "bullet" } } });
    }
  }

  // The budget its cards name, split by card when there's more than one.
  const budget = work.budget?.usd ?? null;
  const n = work.cards.length;
  out.push(NL);
  if (budget === null) out.push(...heading("Budget", "none", "no card names one"));
  else {
    out.push(...heading("Budget", dollars(budget), n > 1 ? `from its ${n} cards` : ""));
    if (n > 1) {
      let i = 0;
      const parts: Part[] = work.cards.map((wc) => {
        const c = o.card(wc.cardId);
        const name = c?.customId ?? c?.name ?? wc.cardId;
        const usd = c?.budgetUsd ?? null;
        // A sibling links to its card; the card the comment is on doesn't need to.
        const link = wc.cardId !== o.cardId && c?.url ? c.url : undefined;
        return usd === null
          ? { label: name, usd: 0, colour: REST, amount: "no budget", link }
          : { label: name, usd, colour: CARD_COLOURS[i++ % CARD_COLOURS.length]!, amount: dollars(usd), share: pct(usd, budget), link };
      });
      out.push(...bar(parts), ...legend("budget", parts));
    }
  }

  // What Claude's runs cost so far, split by stage, against the budget: what's left is the bar's grey rest.
  const claude = o.jobs.filter((j) => AGENT_JOB_TYPES.includes(j.type));
  const costOf = (js: typeof claude) => js.flatMap((j) => j.runs).reduce((a, r) => a + (r.costUsd ?? 0), 0);
  const spent = costOf(claude);
  out.push(NL, ...heading("Cost", dollars(spent), budget ? `${pct(spent, budget)} of the budget` : ""));
  if (spent > 0) {
    const stages: Part[] = [...new Set([...ORDER, ...claude.map((j) => j.type)])]
      .map((t) => ({ label: STAGES[t] ?? t, usd: costOf(claude.filter((j) => j.type === t)), colour: STAGE_COLOUR[t] ?? REST }))
      .filter((s) => s.usd > 0)
      .map((s) => ({ ...s, amount: dollars(s.usd), share: pct(s.usd, spent) }));
    const rest: Part[] = budget !== null && budget > spent ? [{ label: "Left", usd: budget - spent, colour: REST, amount: dollars(budget - spent) }] : [];
    out.push(...bar([...stages, ...rest]), ...legend("cost", [...stages, ...rest]));
    if (budget !== null && spent > budget) out.push(coloured(`Over the budget by ${dollars(spent - budget)}`, "red"), NL);
  }
  return out;
}

/** The comment's text, a table's rows as their cells between `|` (for tests and logs). */
export const commentText = (blocks: ClickUpCommentBlock[]) =>
  blocks
    .map((b) => {
      const t = b["table-embed"] as { rows: unknown[]; columns: unknown[]; cells: Record<string, { content: Piece[] }> } | undefined;
      if (!t) return b.text ?? "";
      const cell = (r: number, c: number) => t.cells[`${r}:${c}`]!.content.map((p) => p.insert).join("").trimEnd();
      return t.rows.map((_, r) => t.columns.map((_, c) => cell(r + 1, c + 1)).join(" | ").trimEnd()).join("\n");
    })
    .join("");
