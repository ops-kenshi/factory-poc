import type { Job, Run } from "@factory/core";
import { expect, test } from "bun:test";
import { phasesOf, runTime, runTimes, timesByType } from "./phases.ts";

let t = 0;
const run = (attempt: number, outcome: Run["outcome"]): Run => ({
  id: `r${++t}`,
  jobId: "",
  attempt,
  outcome,
  exitCode: null,
  model: null,
  sessionId: null,
  continues: null,
  tmuxSession: null,
  dir: "",
  costUsd: null,
  tokens: null,
  error: null,
  startedAt: t,
  finishedAt: outcome === "running" ? null : t,
});
const job = (type: string, state: Job["state"], runs: Run[]): Job & { runs: Run[] } => ({
  id: `j${++t}`,
  projectId: "p",
  type,
  workId: "w",
  state,
  attempts: runs.length,
  maxAttempts: 3,
  notBefore: 0,
  dedupeKey: "",
  payload: {},
  createdByEvent: null,
  lastError: null,
  createdAt: t,
  updatedAt: t,
  runs,
});
const shown = (ps: ReturnType<typeof phasesOf>) => ps.map((p) => `${p.state} ${p.label}`);

test("a pending work's phases are its four stages, all to come", () => {
  expect(shown(phasesOf({ status: "pending" }, []))).toEqual(["future Planning", "future Development", "future Testing", "future Delivery"]);
});

test("a failure, the learn after it and planning again are listed as they happened, then what's left", () => {
  const planning1 = job("planning", "succeeded", [run(1, "succeeded")]);
  const dev = job("development", "failed", [run(1, "failed")]);
  const learn = job("learn", "succeeded", [run(1, "succeeded")]);
  const planning2 = job("planning", "leased", [run(1, "running")]);
  const setup = job("worktree", "succeeded", [run(1, "succeeded")]);
  expect(shown(phasesOf({ status: "active" }, [setup, planning2, learn, dev, planning1]))).toEqual([
    "done Planning",
    "failed Development",
    "done Learning",
    "running Planning",
    "future Development",
    "future Testing",
    "future Delivery",
  ]);
});

test("each attempt is its own phase, and a retry not yet started is to come", () => {
  const planning = job("planning", "succeeded", [run(1, "succeeded")]);
  const dev = job("development", "waiting", [run(1, "failed")]);
  const ps = phasesOf({ status: "active" }, [planning, dev]);
  expect(shown(ps)).toEqual(["done Planning", "failed Development", "future Development · 2", "future Testing", "future Delivery"]);
  expect(ps.filter((p) => p.state === "future").every((p) => p.runId === null)).toBe(true);
});

test("a delivered or cancelled work has nothing to come", () => {
  const jobs = [job("planning", "succeeded", [run(1, "succeeded")])];
  expect(shown(phasesOf({ status: "delivered" }, jobs))).toEqual(["done Planning"]);
  expect(shown(phasesOf({ status: "cancelled" }, jobs))).toEqual(["done Planning"]);
});

test("a lost or cancelled run is a failure", () => {
  const ps = phasesOf({ status: "waiting" }, [job("planning", "failed", [run(1, "lost"), run(2, "cancelled")])]);
  expect(shown(ps).slice(0, 2)).toEqual(["failed Planning", "failed Planning · 2"]);
});

test("run times add up every attempt, the phases' apart from the other jobs'; a running one until now", () => {
  const at = (r: Run, start: number, end: number | null) => ({ ...r, startedAt: start, finishedAt: end });
  const jobs = [
    job("planning", "failed", [at(run(1, "failed"), 0, 60_000), at(run(2, "succeeded"), 100_000, 160_000)]),
    job("development", "leased", [at(run(1, "lost"), 170_000, null), at(run(2, "running"), 200_000, null)]),
    job("worktree", "succeeded", [at(run(1, "succeeded"), 0, 850)]),
    job("tracker.move", "succeeded", [at(run(1, "succeeded"), 0, 150)]),
  ];
  // A lost run that never ended counts nothing; the running one counts until now.
  expect(runTimes(jobs, 230_000)).toEqual({ phases: 150_000, jobs: 1_000 });
  // Each type's attempts added up: planning's failure and its retry.
  expect(timesByType(jobs, 230_000)).toMatchObject({ planning: 120_000, development: 30_000, worktree: 850 });
  expect([runTime(850), runTime(12_000), runTime(150_000)]).toEqual(["850ms", "12s", "2m"]);
});
