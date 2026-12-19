import { expect, test } from "bun:test";
import type { Job, Run } from "@factory/core";
import { sessionLabel } from "./jobs.ts";

const run = (id: string, attempt: number, continues: Run["continues"] = null): Run => ({ id, jobId: "j", attempt, outcome: "succeeded", exitCode: 0, model: null, sessionId: null, continues, tmuxSession: null, dir: "", costUsd: null, tokens: null, error: null, startedAt: 1, finishedAt: 2 });
const job = (type: string, runs: Run[]) => ({ id: type, projectId: "p", type, workId: "w", state: "succeeded", attempts: 1, maxAttempts: 2, notBefore: 0, dedupeKey: type, payload: {}, createdByEvent: null, lastError: null, createdAt: 1, updatedAt: 1, runs }) as Job & { runs: Run[] };

test("a run's session: new, continuing an earlier run, a copy of one, or one that's no longer listed", () => {
  const jobs = [job("planning", [run("p1", 1)]), job("development", [run("d1", 1), run("d2", 2)])];
  expect(sessionLabel(run("x", 1), jobs)).toEqual({ lead: "new conversation", name: null });
  expect(sessionLabel(run("x", 1, { runId: "p1", copy: false }), jobs)).toEqual({ lead: "continues ", name: "Planning #1" });
  expect(sessionLabel(run("x", 1, { runId: "d2", copy: true }), jobs)).toEqual({ lead: "copy of ", name: "Development #2" });
  expect(sessionLabel(run("x", 1, { runId: "gone", copy: false }), jobs)).toEqual({ lead: "continues ", name: "an earlier run" });
});
