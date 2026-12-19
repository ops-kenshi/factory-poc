// A work's phases (its detail's Phases tab): each run of its stages and learn jobs in the order they started, one row per
// attempt (a failed Development, the learn after it, the planning again), then what's still to come.
import { type Job, type Run, STAGES, type Work } from "@factory/core";
import { shortDuration } from "@factory/tui-kit";
import { jobName } from "./jobs.ts";

const PHASE_TYPES: readonly string[] = [...STAGES, "learn"];

export type PhaseState = "running" | "done" | "failed" | "future";

export interface Phase {
  // Null for a future phase: it has no run yet.
  runId: string | null;
  jobId: string | null;
  type: string;
  attempt: number;
  state: PhaseState;
  startedAt: number | null;
  finishedAt: number | null;
  // `Development`, `Development · 2` for a job's later attempt.
  label: string;
}

const stateOf = (r: Run): PhaseState => (r.outcome === "running" ? "running" : r.outcome === "succeeded" ? "done" : "failed");
const label = (type: string, attempt: number) => (attempt > 1 ? `${jobName(type)} · ${attempt}` : jobName(type));

export function phasesOf(work: Pick<Work, "status">, jobs: (Job & { runs: Run[] })[]): Phase[] {
  const own = jobs.filter((j) => PHASE_TYPES.includes(j.type));
  const past: Phase[] = own
    .flatMap((j) =>
      j.runs.map((r) => ({ runId: r.id, jobId: j.id, type: j.type, attempt: r.attempt, state: stateOf(r), startedAt: r.startedAt, finishedAt: r.finishedAt, label: label(j.type, r.attempt) })),
    )
    .sort((a, b) => a.startedAt - b.startedAt);
  if (work.status === "delivered" || work.status === "cancelled") return past;

  // Jobs still to run a next attempt: queued, or waiting to retry, with none running.
  const future: Phase[] = own
    .filter((j) => (j.state === "queued" || j.state === "waiting") && !j.runs.some((r) => r.outcome === "running"))
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((j) => {
      const attempt = Math.max(0, ...j.runs.map((r) => r.attempt)) + 1;
      return { runId: null, jobId: j.id, type: j.type, attempt, state: "future", startedAt: null, finishedAt: null, label: label(j.type, attempt) };
    });
  // Then the stages after the last one run or queued (by time, not by order: planning again comes after development).
  const stageAt = (p: Phase) => STAGES.indexOf(p.type as (typeof STAGES)[number]);
  const latest = [...past, ...future].map(stageAt).filter((i) => i >= 0).at(-1) ?? -1;
  for (const s of STAGES.slice(latest + 1)) future.push({ runId: null, jobId: null, type: s, attempt: 1, state: "future", startedAt: null, finishedAt: null, label: jobName(s) });
  return [...past, ...future];
}

// How long a run took: until now while it runs; one that ended without an end (lost) counts nothing.
const took = (r: Run, now: number) => (r.finishedAt !== null ? Math.max(0, r.finishedAt - r.startedAt) : r.outcome === "running" ? Math.max(0, now - r.startedAt) : 0);

/** How long each of a work's job types ran, every attempt added up (a failed one and its retries): `planning` → ms. */
export function timesByType(jobs: (Job & { runs: Run[] })[], now = Date.now()): Record<string, number> {
  const out: Record<string, number> = {};
  for (const j of jobs) out[j.type] = (out[j.type] ?? 0) + j.runs.reduce((sum, r) => sum + took(r, now), 0);
  return out;
}

/** How long a work's runs took, added up: its phases' (stages and learn, with their retries), and its other jobs'
 * (moving its cards, its worktree, its base). */
export function runTimes(jobs: (Job & { runs: Run[] })[], now = Date.now()): { phases: number; jobs: number } {
  const out = { phases: 0, jobs: 0 };
  for (const [type, ms] of Object.entries(timesByType(jobs, now))) {
    if (PHASE_TYPES.includes(type)) out.phases += ms;
    else out.jobs += ms;
  }
  return out;
}

/** `850ms`, `12s`, `4m`: short, down to the millisecond (a job in the shell can take less than a second). */
export const runTime = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : shortDuration(ms));
