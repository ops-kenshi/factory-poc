// Jobs, their leases and their runs. Only the dispatcher creates jobs; the runner claims them.
import type { Database } from "bun:sqlite";
import { AGENT_JOB_TYPES, type Job, type JobState, type Run, type RunOutcome } from "@factory/core";

type JobRow = {
  id: string;
  project_id: string;
  type: string;
  work_id: string | null;
  state: JobState;
  attempts: number;
  max_attempts: number;
  not_before: number;
  dedupe_key: string;
  payload_json: string;
  created_by_event: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

type RunRow = {
  id: string;
  job_id: string;
  attempt: number;
  outcome: RunOutcome;
  exit_code: number | null;
  model: string | null;
  session_id: string | null;
  continues_run: string | null;
  forked: number;
  tmux_session: string | null;
  dir: string;
  tokens_json: string | null;
  cost_usd: number | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
};

const toJob = (r: JobRow): Job => ({
  id: r.id,
  projectId: r.project_id,
  type: r.type,
  workId: r.work_id,
  state: r.state,
  attempts: r.attempts,
  maxAttempts: r.max_attempts,
  notBefore: r.not_before,
  dedupeKey: r.dedupe_key,
  payload: JSON.parse(r.payload_json),
  createdByEvent: r.created_by_event,
  lastError: r.last_error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toRun = (r: RunRow): Run => ({
  id: r.id,
  jobId: r.job_id,
  attempt: r.attempt,
  outcome: r.outcome,
  exitCode: r.exit_code,
  model: r.model,
  sessionId: r.session_id,
  continues: r.continues_run ? { runId: r.continues_run, copy: !!r.forked } : null,
  tmuxSession: r.tmux_session,
  dir: r.dir,
  costUsd: r.cost_usd,
  tokens: r.tokens_json ? JSON.parse(r.tokens_json) : null,
  error: r.error,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

export interface NewJob {
  projectId: string;
  type: string;
  workId?: string | null;
  maxAttempts: number;
  dedupeKey: string;
  payload?: Record<string, unknown>;
  createdByEvent?: number | null;
}

export interface Lease {
  jobId: string;
  runId: string;
  holder: string;
  heartbeatAt: number;
  expiresAt: number;
}

export const isAgentJob = (type: string) => AGENT_JOB_TYPES.includes(type);

export function jobsRepo(sqlite: Database) {
  const get = (id: string): Job | null => {
    const r = sqlite.query<JobRow, [string]>("SELECT * FROM jobs WHERE id = ?").get(id);
    return r ? toJob(r) : null;
  };
  const getRun = (id: string): Run | null => {
    const r = sqlite.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(id);
    return r ? toRun(r) : null;
  };

  return {
    get,
    getRun,

    // Queues a job unless one with the same dedupe key exists (then returns null).
    enqueue(j: NewJob, now = Date.now()): Job | null {
      const id = Bun.randomUUIDv7();
      const r = sqlite
        .query(
          `INSERT INTO jobs(id, project_id, type, work_id, state, max_attempts, dedupe_key, payload_json, created_by_event, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`,
        )
        .run(id, j.projectId, j.type, j.workId ?? null, j.maxAttempts, j.dedupeKey, JSON.stringify(j.payload ?? {}), j.createdByEvent ?? null, now, now);
      return r.changes ? get(id) : null;
    },

    // Jobs not finished (queued, leased or waiting for a retry), optionally of one type.
    open(projectId: string, type?: string): Job[] {
      return sqlite
        .query<JobRow, [string]>("SELECT * FROM jobs WHERE project_id = ? AND state IN ('queued', 'leased', 'waiting') ORDER BY created_at")
        .all(projectId)
        .map(toJob)
        .filter((j) => !type || j.type === type);
    },

    // The newest run that used this tmux session.
    runBySession(session: string): Run | null {
      const r = sqlite.query<RunRow, [string]>("SELECT * FROM runs WHERE tmux_session = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(session);
      return r ? toRun(r) : null;
    },

    // A work's jobs, oldest first.
    ofWork(workId: string): Job[] {
      return sqlite.query<JobRow, [string]>("SELECT * FROM jobs WHERE work_id = ? ORDER BY created_at, rowid").all(workId).map(toJob);
    },

    // When the last prune of a scope ("global" or a project's id) was queued.
    lastPrune(scope: string): number | null {
      return sqlite.query<{ at: number | null }, [string]>("SELECT MAX(created_at) AS at FROM jobs WHERE type = 'prune' AND json_extract(payload_json, '$.scope') = ?").get(scope)!.at;
    },

    // Newest first.
    recent(projectId: string, limit = 20): Job[] {
      return sqlite
        .query<JobRow, [string, number]>("SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(projectId, limit)
        .map(toJob);
    },

    // Learn and prune jobs come after all others, and a learn job doesn't hold up its work. Takes the oldest due queued job that fits a free pool slot and whose work has no other job leased; leases it
    // to `holder` and starts its run. Call inside a transaction.
    claim(holder: string, slots: { agent: number; shell: number }, o: { now?: number; leaseMs: number; dir: (runId: string) => string }) {
      const now = o.now ?? Date.now();
      const leased = sqlite.query<{ type: string }, []>("SELECT type FROM jobs WHERE state = 'leased'").all();
      const busyAgent = leased.filter((j) => isAgentJob(j.type)).length;
      const busyShell = leased.length - busyAgent;
      const candidates = sqlite
        .query<JobRow, [number]>(
          `SELECT * FROM jobs j WHERE state = 'queued' AND not_before <= ?
             AND (work_id IS NULL OR NOT EXISTS (SELECT 1 FROM jobs o WHERE o.work_id = j.work_id AND o.state = 'leased' AND o.type <> 'learn'))
           ORDER BY type IN ('learn', 'prune'), created_at`,
        )
        .all(now);
      const row = candidates.find((j) => (isAgentJob(j.type) ? busyAgent < slots.agent : busyShell < slots.shell));
      if (!row) return null;
      const runId = Bun.randomUUIDv7();
      const attempt = row.attempts + 1;
      sqlite.query("UPDATE jobs SET state = 'leased', attempts = ?, updated_at = ? WHERE id = ?").run(attempt, now, row.id);
      sqlite
        .query("INSERT INTO leases(job_id, run_id, holder, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, ?)")
        .run(row.id, runId, holder, now, now + o.leaseMs);
      sqlite
        .query("INSERT INTO runs(id, job_id, attempt, outcome, dir, started_at) VALUES (?, ?, ?, 'running', ?, ?)")
        .run(runId, row.id, attempt, o.dir(runId), now);
      return { job: get(row.id)!, run: getRun(runId)! };
    },

    // Sets what the run was started with (model, tmux session, session id).
    runStarted(runId: string, f: { model?: string | null; tmuxSession?: string | null; sessionId?: string | null; continues?: Run["continues"] }): void {
      sqlite
        .query("UPDATE runs SET model = ?, tmux_session = ?, session_id = ?, continues_run = ?, forked = ? WHERE id = ?")
        .run(f.model ?? null, f.tmuxSession ?? null, f.sessionId ?? null, f.continues?.runId ?? null, f.continues?.copy ? 1 : 0, runId);
    },

    // Closes a run and releases its job's lease. The job's next state is the dispatcher's to set.
    finishRun(
      runId: string,
      // sessionId: the conversation's id as the run's result gives it, when it has one.
      f: { outcome: Exclude<RunOutcome, "running">; exitCode?: number | null; error?: string | null; costUsd?: number | null; tokens?: Record<string, number> | null; sessionId?: string | null },
      now = Date.now(),
    ): Run | null {
      const run = getRun(runId);
      if (!run || run.outcome !== "running") return run;
      sqlite
        .query("UPDATE runs SET outcome = ?, exit_code = ?, error = ?, cost_usd = ?, tokens_json = ?, session_id = COALESCE(?, session_id), finished_at = ? WHERE id = ?")
        .run(f.outcome, f.exitCode ?? null, f.error ?? null, f.costUsd ?? null, f.tokens ? JSON.stringify(f.tokens) : null, f.sessionId ?? null, now, runId);
      sqlite.query("DELETE FROM leases WHERE job_id = ? AND run_id = ?").run(run.jobId, runId);
      return getRun(runId);
    },

    setState(jobId: string, state: JobState, o: { notBefore?: number; lastError?: string | null; resetAttempts?: boolean } = {}, now = Date.now()): void {
      sqlite
        .query(
          `UPDATE jobs SET state = ?, not_before = COALESCE(?, not_before), last_error = COALESCE(?, last_error),
             attempts = CASE WHEN ? THEN 0 ELSE attempts END, updated_at = ? WHERE id = ?`,
        )
        .run(state, o.notBefore ?? null, o.lastError ?? null, o.resetAttempts ? 1 : 0, now, jobId);
    },

    run(id: string): Run | null {
      const r = sqlite.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(id);
      return r ? toRun(r) : null;
    },

    runs(jobId: string): Run[] {
      return sqlite.query<RunRow, [string]>("SELECT * FROM runs WHERE job_id = ? ORDER BY attempt").all(jobId).map(toRun);
    },

    // The newest runs of any project, newest first.
    recentRuns(limit = 10): Run[] {
      return sqlite.query<RunRow, [number]>("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?").all(limit).map(toRun);
    },

    // Runs still marked running (after a restart, the runner looks at each).
    running(): Run[] {
      return sqlite.query<RunRow, []>("SELECT * FROM runs WHERE outcome = 'running' ORDER BY started_at").all().map(toRun);
    },

    lease(jobId: string): Lease | null {
      const r = sqlite
        .query<{ job_id: string; run_id: string; holder: string; heartbeat_at: number; expires_at: number }, [string]>(
          "SELECT * FROM leases WHERE job_id = ?",
        )
        .get(jobId);
      return r ? { jobId: r.job_id, runId: r.run_id, holder: r.holder, heartbeatAt: r.heartbeat_at, expiresAt: r.expires_at } : null;
    },

    heartbeat(runId: string, leaseMs: number, now = Date.now()): void {
      sqlite.query("UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE run_id = ?").run(now, now + leaseMs, runId);
    },

    expiredLeases(now = Date.now()): Lease[] {
      return sqlite
        .query<{ job_id: string; run_id: string; holder: string; heartbeat_at: number; expires_at: number }, [number]>(
          "SELECT * FROM leases WHERE expires_at < ?",
        )
        .all(now)
        .map((r) => ({ jobId: r.job_id, runId: r.run_id, holder: r.holder, heartbeatAt: r.heartbeat_at, expiresAt: r.expires_at }));
    },
  };
}
