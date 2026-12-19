import { expect, test } from "bun:test";
import type { Card, Job, Run, Work } from "@factory/core";
import { BAR_WIDTH, cellsOf, commentText, deliveryComment } from "./delivery-comment.ts";

const card = (id: string, customId: string, budgetUsd: number | null) => ({ id, customId, name: `Card ${customId}`, url: `https://app.clickup.com/t/${id}`, budgetUsd }) as Card;
const cards: Record<string, Card> = { a: card("a", "MER-1", 3), b: card("b", "MER-2", 6), c: card("c", "MER-3", null) };
const run = (costUsd: number | null): Run => ({ costUsd }) as Run;
const job = (type: string, ...costs: (number | null)[]) => ({ type, runs: costs.map(run) }) as Job & { runs: Run[] };
const work = (ids: string[], usd: number | null) =>
  ({ number: 4, title: "Export", cards: ids.map((cardId) => ({ cardId, part: cardId === "b" ? "the API" : null })), budget: { usd, cards: 0 } }) as unknown as Work;
const head = "Pull request for WO-4 (Export): https://github.com/o/r/pull/9";
const jobs = [job("planning", 0.5, 0.41), job("development", 3.12), job("testing", 0.91), job("tracker.move", null), job("delivery")];

const colourOf = (blocks: ReturnType<typeof deliveryComment>) => blocks.filter((b) => b.attributes?.["color-class"]).map((b) => `${b.attributes!["color-class"]}:${b.text}`);

test("on a card of a work with several: the PR, its siblings, then the budget and the cost, each a bar and a legend", () => {
  const blocks = deliveryComment({ work: work(["a", "b", "c"], 9), head, cardId: "a", card: (id) => cards[id] ?? null, jobs });
  const line = "━".repeat(BAR_WIDTH);
  expect(commentText(blocks)).toBe(
    [
      head,
      "",
      "Sibling cards (also in WO-4)",
      "[MER-2] Card MER-2 (part: the API): https://app.clickup.com/t/b",
      "[MER-3] Card MER-3: https://app.clickup.com/t/c",
      "",
      "Budget  $9 · from its 3 cards",
      line,
      "● MER-1 | $3 | 33%",
      "● MER-2 | $6 | 67%",
      "● MER-3 | no budget |",
      "",
      "Cost  $4.94 · 55% of the budget",
      line,
      "● Planning | $0.91 | 18%",
      "● Development | $3.12 | 63%",
      "● Testing | $0.91 | 18%",
      "● Left | $4.06 |",
      "",
    ].join("\n"),
  );
  // The bars in the TUI's colours: the cards with a budget in the series' order, the stages in theirs, the rest grey.
  const cells = (b: string[]) => b.map((x) => `${x.split(":")[0]}:${x.split(":")[1]!.length}`);
  expect(cells(colourOf(blocks))).toEqual(["blue:11", "yellow:21", "blue:3", "yellow:11", "purple:3", "grey:15"]);
  // Each legend is a ClickUp table: a row a part, its dot in the part's colour, a sibling's label a link to its card.
  const tables = blocks.filter((b) => b.type === "table-embed").map((b) => b["table-embed"] as { rows: unknown[]; columns: { attributes: { width: string } }[]; cells: Record<string, { content: { insert: string; attributes?: Record<string, unknown> }[] }> });
  expect(tables).toHaveLength(2);
  const [budgetT, costT] = tables;
  expect(budgetT!.rows).toHaveLength(3);
  expect(budgetT!.columns).toHaveLength(3);
  expect(budgetT!.cells["1:1"]!.content).toEqual([{ insert: "●", attributes: { "color-class": "blue" } }, { insert: " " }, { insert: "MER-1" }, { insert: "\n" }]);
  expect(budgetT!.cells["2:1"]!.content[2]).toEqual({ insert: "MER-2", attributes: { link: "https://app.clickup.com/t/b" } });
  expect(budgetT!.cells["3:1"]!.content[0]).toEqual({ insert: "●", attributes: { "color-class": "grey" } });
  expect(costT!.cells["3:1"]!.content[0]).toEqual({ insert: "●", attributes: { "color-class": "purple" } });
  expect(costT!.cells["2:2"]!.content[0]).toEqual({ insert: "$3.12" });
  // Siblings are a bulleted list.
  expect(blocks.filter((b) => b.attributes && "list" in b.attributes)).toHaveLength(2);
});

test("one card: no siblings and no split of the budget; over it, or with none, says so", () => {
  const blocks = deliveryComment({ work: work(["a"], 3), head, cardId: "a", card: (id) => cards[id] ?? null, jobs });
  const one = commentText(blocks);
  expect(one).not.toContain("Sibling");
  expect(one).toContain(`\nBudget  $3\n\nCost  $4.94 · 165% of the budget\n${"━".repeat(BAR_WIDTH)}\n`);
  expect(one).not.toContain("Left");
  expect(colourOf(blocks).at(-1)).toBe("red:Over the budget by $1.94");
  const none = commentText(deliveryComment({ work: work(["c"], null), head, cardId: "c", card: (id) => cards[id] ?? null, jobs: [] }));
  expect(none).toBe(`${head}\n\nBudget  none · no card names one\n\nCost  $0\n`);
});

test("a bar's cells add up to its width, and a part with a value gets at least one", () => {
  expect(cellsOf([1, 1, 1], 50)).toEqual([17, 17, 16]);
  expect(cellsOf([1000, 1, 0], 50)).toEqual([49, 1, 0]);
  expect(cellsOf([0, 0], 50)).toEqual([0, 0]);
  for (const v of [[3, 6], [0.91, 3.12, 0.91, 4.06], [5, 0.01, 0.01, 0.01]]) expect(cellsOf(v, 50).reduce((a, n) => a + n, 0)).toBe(50);
});
