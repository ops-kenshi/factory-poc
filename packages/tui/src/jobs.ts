// What jobs are called, in the main screen and in search.
import type { Job, Run } from "@factory/core";

const JOB_NAMES: Record<string, string> = {
  "work-creation": "Grouping",
  planning: "Planning",
  development: "Development",
  testing: "Testing",
  delivery: "Delivery",
  learn: "Learning",
  prune: "Pruning",
  worktree: "Worktree",
  base: "Branch base",
  "tracker.blocked": "Blocked note",
  "tracker.move": "Move cards",
  "tracker.needs-info": "Needs-info tag",
  "tracker.untag": "Take off the tag",
};
export const jobName = (type: string) => JOB_NAMES[type] ?? type;

/** `Planning · WO-3`, `Grouping · 9 cards`. `work`: its work's number, if it has one. */
export function jobTitle(j: Job, work: number | undefined): string {
  const cards = Array.isArray(j.payload.cards) ? j.payload.cards.length : 0;
  return `${jobName(j.type)}${work ? ` · WO-${work}` : j.type === "work-creation" && cards ? ` · ${cards} card${cards === 1 ? "" : "s"}` : ""}`;
}

/** Which Claude conversation a run had (docs/WORK_ORDERS.md "Sessions"): `new conversation`, or `continues` / `copy of`
 * and the earlier run, named from `jobs` (`Planning #1`), or `an earlier run` when it isn't among them. */
export function sessionLabel(run: Run, jobs: (Job & { runs: Run[] })[]): { lead: string; name: string | null } {
  if (!run.continues) return { lead: "new conversation", name: null };
  const { runId, copy } = run.continues;
  const from = jobs.flatMap((j) => j.runs.map((r) => ({ r, type: j.type }))).find((x) => x.r.id === runId);
  return { lead: copy ? "copy of " : "continues ", name: from ? `${jobName(from.type)} #${from.r.attempt}` : "an earlier run" };
}

export const ongoing = (j: Job) => j.state === "queued" || j.state === "leased" || j.state === "waiting";
