// Money, as split bars (docs/tui-theme.md "Split bars"): a work's budget split by its cards, and what its Claude jobs
// cost split by stage, against that budget; a job's cost against its work's budget. From each run's end (Claude's
// total_cost_usd and usage); a run's cost comes when it ends.
import { AGENT_JOB_TYPES, type Card, dollars, type Job, type Run, type Work } from "@factory/core";
import { dimSeg, legend, type Part, type Seg, splitBar, theme } from "@factory/tui-kit";
import { jobName } from "./jobs.ts";

type JobRuns = Job & { runs: Run[] };

/** 950, 12k, 1.2M. */
export function tokenCount(n: number): string {
  if (n < 1_000) return String(n);
  if (n < 999_500) return `${n < 10_000 ? (n / 1_000).toFixed(1).replace(/\.0$/, "") : Math.round(n / 1_000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** $3, $2.50, $0.23; under a cent, $0.004. */
export { dollars };

// Each stage keeps its colour wherever it's shown.
const STAGE_ORDER = ["planning", "development", "testing", "delivery", "work-creation", "learn", "prune"];
// A job that isn't one of these (moving cards, the worktree) is grey.
export const jobColor = (type: string) => {
  const at = STAGE_ORDER.indexOf(type);
  return at < 0 ? theme.gone : theme.series[at % theme.series.length]!;
};

// The kinds Claude reports, in the order shown.
const KINDS: [string, string][] = [
  ["input", "in"],
  ["output", "out"],
  ["cacheRead", "cache read"],
  ["cacheWrite", "cache write"],
];
const sumTokens = (runs: Run[]) => {
  const out: Record<string, number> = {};
  for (const r of runs) for (const [k, v] of Object.entries(r.tokens ?? {})) out[k] = (out[k] ?? 0) + v;
  return out;
};
const costOf = (runs: Run[]) => runs.reduce((a, r) => a + (r.costUsd ?? 0), 0);
const label = (k: string): Seg => dimSeg(k.padEnd(12));

// `Tokens  1.2k in · 3.4k out · …`, or nothing when there are none.
function tokensLine(runs: Run[]): Seg[][] {
  const t = sumTokens(runs);
  const parts = KINDS.filter(([k]) => t[k]).map(([k, l]) => `${tokenCount(t[k]!)} ${l}`);
  return parts.length ? [[label("Tokens"), dimSeg(parts.join(" · "))]] : [];
}

// `· 37% of the budget`: amber from 80%, red past it.
function shareOf(cost: number, budget: number | null): Seg[] {
  if (!budget) return [];
  const pct = Math.round((cost / budget) * 100);
  return [dimSeg(" · "), { text: `${pct}% of the budget`, fg: pct > 100 ? theme.failure : pct >= 80 ? theme.waiting : undefined, bold: pct >= 80 || undefined }];
}

const running = (runs: Run[]) => (runs.some((r) => r.outcome === "running") ? [dimSeg(" · so far: a run's cost comes when it ends")] : []);

/** A work's: its budget split by its cards (when the daemon sends one), then what its Claude jobs cost split by stage,
 * against the budget. `jobs`: null until the work's jobs are read. */
export function workMoney(o: { work: Pick<Work, "budget" | "cards">; card: (id: string) => Card | undefined; jobs: JobRuns[] | null; width: number }): Seg[][] {
  const { work, width } = o;
  const lines: Seg[][] = [];
  const budget = work.budget?.usd ?? null;
  // No budget at all: a daemon from before budgets, which doesn't send one.
  if (work.budget && work.cards.length) {
    const n = work.cards.length;
    if (budget === null) lines.push([label("Budget"), dimSeg("none: no card names one (a “budget: 5 USD” line or a Budget field)")]);
    else {
      const from = work.budget.cards === n ? (n === 1 ? "its card" : `its ${n} cards`) : `${work.budget.cards} of its ${n} cards`;
      lines.push([label("Budget"), { text: dollars(budget), bold: true }, dimSeg(` · from ${from}`)]);
      // Split by card, when there's more than one to split.
      if (n > 1) {
        let i = 0;
        const parts: Part[] = work.cards.map((wc) => {
          const c = o.card(wc.cardId);
          const name = c?.customId ?? (c?.name ? (c.name.length > 24 ? `${c.name.slice(0, 23)}…` : c.name) : wc.cardId);
          const usd = c?.budgetUsd ?? null;
          return usd === null
            ? { label: name, value: 0, color: theme.dim, note: "no budget", legendOnly: true }
            : { label: name, value: usd, color: theme.series[i++ % theme.series.length]!, note: dollars(usd) };
        });
        lines.push(splitBar(parts, width), ...legend(parts, width));
      }
    }
  }
  const claude = (o.jobs ?? []).filter((j) => AGENT_JOB_TYPES.includes(j.type));
  if (!claude.length) return lines;
  const runs = claude.flatMap((j) => j.runs);
  const cost = costOf(runs);
  if (lines.length) lines.push([]);
  lines.push([label("Cost"), { text: dollars(cost), bold: true, fg: budget && cost > budget ? theme.failure : undefined }, ...shareOf(cost, budget), ...running(runs)]);
  // By stage (a work planned again has two Planning jobs: one part), in the stages' order.
  const types = [...new Set(claude.map((j) => j.type))].sort((a, b) => STAGE_ORDER.indexOf(a) - STAGE_ORDER.indexOf(b));
  const parts: Part[] = types.map((t) => {
    const v = costOf(claude.filter((j) => j.type === t).flatMap((j) => j.runs));
    return { label: jobName(t), value: v, color: jobColor(t), note: dollars(v) };
  });
  // What's left of the budget: the faint track, in the legend without a share (the shares are of the cost).
  const left: Part[] = budget && cost < budget ? [{ label: "Left", value: 0, color: theme.quiet, note: dollars(budget - cost), legendOnly: true }] : [];
  if (cost > 0) lines.push(splitBar(parts, width, budget ?? undefined), ...legend([...parts, ...left], width, cost));
  lines.push(...tokensLine(runs));
  return lines;
}

/** A job's: its cost against its work's budget (the rest of the work's spend dim, what's left faint), and its tokens.
 * `workJobs`: the work's jobs as known, this one among them. */
export function jobMoney(o: { job: JobRuns; work?: Pick<Work, "number" | "budget">; workJobs: JobRuns[]; width: number }): Seg[][] {
  const { job, work, width } = o;
  if (!AGENT_JOB_TYPES.includes(job.type)) return [];
  const cost = costOf(job.runs);
  const budget = work?.budget?.usd ?? null;
  const lines: Seg[][] = [];
  if (work && budget !== null) lines.push([label("Budget"), { text: dollars(budget), bold: true }, dimSeg(` · WO-${work.number}'s cards`)]);
  lines.push([label("Cost"), { text: dollars(cost), bold: true, fg: budget && cost > budget ? theme.failure : undefined }, ...shareOf(cost, budget), ...running(job.runs)]);
  if (work && budget) {
    const rest = costOf(o.workJobs.filter((j) => j.id !== job.id && AGENT_JOB_TYPES.includes(j.type)).flatMap((j) => j.runs));
    const left = Math.max(0, budget - cost - rest);
    const parts: Part[] = [
      { label: "This job", value: cost, color: jobColor(job.type), note: dollars(cost) },
      { label: `Rest of WO-${work.number}`, value: rest, color: theme.dim, note: dollars(rest) },
      { label: "Left", value: left, color: theme.quiet, note: dollars(left) },
    ];
    lines.push(splitBar(parts, width, budget), ...legend(parts, width, Math.max(budget, cost + rest)));
  }
  lines.push(...tokensLine(job.runs));
  return lines;
}
