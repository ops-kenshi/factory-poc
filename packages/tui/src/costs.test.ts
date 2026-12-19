import { expect, test } from "bun:test";
import type { Card, Job, Run } from "@factory/core";
import { type Seg, theme } from "@factory/tui-kit";
import { jobColor, jobMoney, tokenCount, workMoney } from "./costs.ts";

const text = (l: Seg[]) => l.map((s) => s.text).join("");
const run = (o: Partial<Run>): Run => ({ id: "r", jobId: "j", attempt: 1, outcome: "succeeded", exitCode: 0, model: null, sessionId: null, continues: null, tmuxSession: null, dir: "", costUsd: null, tokens: null, error: null, startedAt: 1, finishedAt: 2, ...o });
const job = (id: string, type: string, runs: Run[]) => ({ id, projectId: "p", type, workId: "w", state: "succeeded", attempts: 1, maxAttempts: 2, notBefore: 0, dedupeKey: id, payload: {}, createdByEvent: null, lastError: null, createdAt: 1, updatedAt: 1, runs }) as Job & { runs: Run[] };
// The bar's cells, a character each: the part's place in the palette, `.` for what's left, `-` for dim.
const bar = (l: Seg[]) => l.map((s) => s.text.replace(/━/g, s.fg === theme.quiet ? "." : s.fg === theme.dim ? "-" : String(theme.series.indexOf(s.fg!)))).join("");
const cards: Record<string, Partial<Card>> = { a: { customId: "MER-1", budgetUsd: 3 }, b: { customId: "MER-2", budgetUsd: 6 }, c: { customId: "MER-3", budgetUsd: null } };
const card = (id: string) => cards[id] as Card | undefined;
const work = (ids: string[], usd: number | null, n: number) => ({ number: 1, cards: ids.map((cardId) => ({ cardId, part: null })), budget: { usd, cards: n } });

test("token counts are short", () => {
  expect([950, 1_000, 1_250, 12_345, 999_499, 999_500, 1_234_567].map(tokenCount)).toEqual(["950", "1k", "1.3k", "12k", "999k", "1M", "1.2M"]);
});

test("a work's budget is its cards' added up, split by card in a bar; a card with none is in the legend only", () => {
  const lines = workMoney({ work: work(["a", "b", "c"], 9, 2), card, jobs: null, width: 30 });
  expect(lines.map(text)[0]).toBe("Budget      $9 · from 2 of its 3 cards");
  expect(bar(lines[1]!)).toBe("0".repeat(10) + "1".repeat(20));
  expect(text(lines[2]!)).toBe("● MER-1 $3 33%  ● MER-2 $6 67%");
  expect(text(lines[3]!)).toBe("● MER-3 no budget");
  // One card: its budget, no bar.
  expect(workMoney({ work: work(["a"], 3, 1), card, jobs: null, width: 30 }).map(text)).toEqual(["Budget      $3 · from its card"]);
  expect(text(workMoney({ work: work(["c"], null, 0), card, jobs: null, width: 30 })[0]!)).toStartWith("Budget      none: no card names one");
  // From a daemon that sends no budget: nothing.
  expect(workMoney({ work: { cards: [{ cardId: "a", part: null }] } as never, card, jobs: null, width: 30 })).toEqual([]);
});

test("its cost is split by stage against the budget, what's left a faint track; the share of the budget turns amber, then red", () => {
  const jobs = [
    job("p1", "planning", [run({ costUsd: 1, tokens: { input: 1_000, output: 2_500 } })]),
    job("p2", "planning", [run({ costUsd: 0.5 })]),
    job("d", "development", [run({ costUsd: 3, tokens: { cacheRead: 200_000 } })]),
    job("m", "tracker.move", [run({})]),
  ];
  const lines = workMoney({ work: work(["a"], 9, 1), card, jobs, width: 18 });
  expect(lines.map(text).slice(2)).toEqual([
    "Cost        $4.50 · 50% of the budget",
    "━".repeat(18),
    "● Planning $1.50 33%",
    "● Development $3 67%",
    "● Left $4.50",
    "Tokens      1k in · 2.5k out · 200k cache read",
  ]);
  // The two Planning jobs are one part, in Planning's colour.
  expect(bar(lines[3]!)).toBe("000111111.........");
  expect(lines[3]![0]!.fg).toBe(jobColor("planning"));
  // Not a stage of Claude's: grey, as in the References' pills.
  expect(jobColor("tracker.move")).toBe(theme.gone);
  const pct = (usd: number) => workMoney({ work: work(["a"], usd, 1), card, jobs, width: 18 })[2]!.find((s) => s.text.includes("%"))!;
  expect([pct(9).fg, pct(5.5).fg, pct(4).fg]).toEqual([undefined, theme.waiting, theme.failure]);
  // Over budget: no track, no Left.
  expect(bar(workMoney({ work: work(["a"], 4, 1), card, jobs, width: 18 })[3]!)).not.toContain(".");
  // No budget: the bar is the cost alone.
  expect(bar(workMoney({ work: work(["c"], null, 0), card, jobs, width: 18 })[3]!)).toBe("000000111111111111");
});

test("a job's cost is shown against its work's budget, finished or not, with the rest of the work's spend", () => {
  const dev = job("d", "development", [run({ costUsd: 1, tokens: { output: 2_000 } }), run({ costUsd: 0.5, attempt: 2 })]);
  const all = [dev, job("p", "planning", [run({ costUsd: 1.5 })])];
  const lines = jobMoney({ job: dev, work: work(["a"], 6, 1), workJobs: all, width: 12 });
  expect(lines.map(text)).toEqual([
    "Budget      $6 · WO-1's cards",
    "Cost        $1.50 · 25% of the budget",
    "━".repeat(12),
    "● This job $1.50 25%",
    "● Rest of WO-1 $1.50 25%",
    "● Left $3 50%",
    "Tokens      2k out",
  ]);
  expect(bar(lines[2]!)).toBe("111---......");
  // Without a work (grouping): its cost and tokens.
  expect(jobMoney({ job: dev, workJobs: [], width: 12 }).map(text)).toEqual(["Cost        $1.50", "Tokens      2k out"]);
  // A job that isn't Claude's costs nothing: nothing to show.
  expect(jobMoney({ job: job("m", "tracker.move", []), workJobs: [], width: 12 })).toEqual([]);
});
