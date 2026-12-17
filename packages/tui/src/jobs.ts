// What jobs are called, in the main screen and in search.
import type { Job } from "@factory/core";

const JOB_NAMES: Record<string, string> = {
  "work-creation": "Grouping",
  planning: "Planning",
  development: "Development",
  testing: "Testing",
  delivery: "Delivery",
  learn: "Learning",
  prune: "Pruning",
  worktree: "Worktree",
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

export const ongoing = (j: Job) => j.state === "queued" || j.state === "leased" || j.state === "waiting";
