// The runner (plan "Daemon → Runner"): claims queued jobs into free pool slots, starts each run through its job's
// handler and the Launcher (tmux), watches it, heartbeats its lease, and when it ends appends run.succeeded or
// run.failed with whatever the handler made of the result. Job states are the dispatcher's to set.
import type { NewEvent } from "@factory/core";
import type { AgentSpec, Launcher, RunResult } from "@factory/agent";
import { readResult } from "@factory/agent";
import type { Db } from "@factory/db";
import type { Job, Run } from "@factory/core";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EventLog } from "./event-log.ts";

export const LEASE_MS = 60_000;
// A finished run's tmux session stays open this long, so its output can still be read by attaching.
export const KEEP_SESSION_MS = 10 * 60_000;
const HEARTBEAT_MS = 15_000;

export type Verdict =
  | { ok: true; events?: NewEvent[]; summary?: Record<string, unknown> }
  // `final`: trying again as things are would end the same, so a person is asked at once. `refused`: the commands it
  // wasn't allowed to run.
  | { ok: false; error: string; final?: boolean; refused?: string[] };

// Agent jobs run `claude -p` in tmux and are finished from what the run left; shell jobs run in the daemon.
export type JobHandler =
  | {
      kind?: "agent";
      // What to run, or null when there's nothing left to do (the run succeeds at once).
      prepare(job: Job, run: Run): Promise<AgentSpec | null>;
      finish(job: Job, run: Run, r: { exitCode: number; result: RunResult | null; stderr: string }): Verdict | Promise<Verdict>;
    }
  | { kind: "shell"; run(job: Job, run: Run): Promise<Verdict> };

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const stderrTail = (dir: string) => {
  const f = join(dir, "stderr.log");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").slice(-8).join("\n") : "";
};

export function createRunner(o: {
  db: Db;
  log: EventLog;
  launcher: Launcher;
  holder: string;
  runsDir: string;
  handlers: Record<string, JobHandler>;
  slots?: { agent: number; shell: number };
}) {
  const { db, log, launcher } = o;
  const slots = o.slots ?? { agent: 1, shell: 2 };
  // Runs this daemon is watching.
  const active = new Map<string, { job: Job; run: Run; beatAt: number }>();
  // Runs being finished, or shell jobs running in this process.
  const busy = new Set<string>();
  // Set when the daemon stops: a job still finishing then writes nothing (its db is closing); the next start recovers it.
  let stopped = false;

  const emitRun = (job: Job, run: Run, kind: "run.started" | "run.succeeded" | "run.failed", payload: Record<string, unknown> = {}) =>
    log.append({ kind, source: "runner", projectId: job.projectId, workId: job.workId, jobId: job.id, runId: run.id, payload: { type: job.type, attempt: run.attempt, ...payload } });

  // What a run itself cost. A run that continues another's conversation is reported with the conversation's total, so
  // the total the run it continues reported is taken off (that one's own report, which holds everything before it).
  const ownCost = (run: Run, result: RunResult | null | undefined): number | null => {
    const total = result?.costUsd ?? null;
    if (total === null || !result?.cumulative || !run.continues) return total;
    const from = db.jobs.run(run.continues.runId);
    const before = from ? (readResult(from.dir)?.costUsd ?? from.costUsd ?? 0) : 0;
    return Math.max(0, Math.round((total - before) * 1e7) / 1e7);
  };

  // Ends a run: the handler's events and the run's outcome, in one transaction.
  const end = (job: Job, run: Run, verdict: Verdict, f: { exitCode?: number | null; result?: RunResult | null; lost?: boolean } = {}) => {
    active.delete(run.id);
    if (stopped) return;
    const costUsd = ownCost(run, f.result);
    db.tx(() => {
      const outcome = f.lost ? "lost" : verdict.ok ? "succeeded" : "failed";
      db.jobs.finishRun(run.id, {
        outcome,
        exitCode: f.exitCode ?? null,
        error: verdict.ok ? null : verdict.error,
        costUsd,
        tokens: f.result?.tokens ?? null,
        sessionId: f.result?.sessionId ?? null,
      });
      if (verdict.ok) {
        for (const e of verdict.events ?? []) log.append({ projectId: job.projectId, workId: job.workId, jobId: job.id, runId: run.id, ...e });
        emitRun(job, run, "run.succeeded", { costUsd, ...verdict.summary });
      } else emitRun(job, run, "run.failed", { error: verdict.error, lost: !!f.lost, ...(verdict.final ? { final: true } : {}), ...(verdict.refused?.length ? { refused: verdict.refused } : {}) });
    });
  };

  const start = async (job: Job, run: Run) => {
    const handler = o.handlers[job.type];
    if (!handler) return end(job, run, { ok: false, error: `No handler for job type ${job.type}` });
    if (handler.kind === "shell") {
      busy.add(run.id);
      emitRun(job, run, "run.started");
      let verdict: Verdict;
      try {
        verdict = await handler.run(job, run);
      } catch (err) {
        verdict = { ok: false, error: errText(err) };
      }
      busy.delete(run.id);
      return end(job, run, verdict, { exitCode: verdict.ok ? 0 : 1 });
    }
    try {
      const spec = await handler.prepare(job, run);
      if (!spec) return end(job, run, { ok: true, summary: { skipped: true } });
      const { tmuxSession } = await launcher.start(spec);
      // A copy (fork) gets its id from Claude Code: it's saved when the run finishes.
      db.jobs.runStarted(run.id, { model: spec.claude.model, tmuxSession, sessionId: spec.claude.fork ? null : (spec.claude.resume ?? spec.claude.sessionId ?? null), continues: spec.continues ?? null });
      const started = db.jobs.getRun(run.id)!;
      active.set(run.id, { job, run: started, beatAt: Date.now() });
      emitRun(job, started, "run.started", { tmuxSession, model: spec.claude.model });
    } catch (err) {
      end(job, run, { ok: false, error: errText(err) });
    }
  };

  const finishExited = async (job: Job, run: Run, exitCode: number) => {
    if (busy.has(run.id)) return;
    busy.add(run.id);
    active.delete(run.id);
    const handler = o.handlers[job.type];
    const result = readResult(run.dir);
    let verdict: Verdict;
    try {
      verdict =
        handler && handler.kind !== "shell"
          ? await handler.finish(job, run, { exitCode, result, stderr: stderrTail(run.dir) })
          : { ok: false, error: "no handler" };
    } catch (err) {
      verdict = { ok: false, error: errText(err) };
    }
    busy.delete(run.id);
    end(job, run, verdict, { exitCode, result });
  };

  // Looks at each watched run once.
  const poll = () => {
    const now = Date.now();
    for (const a of [...active.values()]) {
      const s = launcher.state(a.run.dir, a.run.tmuxSession);
      if (s.state === "exited") void finishExited(a.job, a.run, s.exitCode);
      else if (s.state === "lost") end(a.job, a.run, { ok: false, error: "The run's tmux session ended without an exit code (lost)" }, { lost: true, exitCode: 137 });
      else if (now - a.beatAt >= HEARTBEAT_MS) {
        db.jobs.heartbeat(a.run.id, LEASE_MS, now);
        a.beatAt = now;
      }
    }
  };

  // Claims and starts what fits.
  const claim = () => {
    for (;;) {
      const claimed = db.tx(() => db.jobs.claim(o.holder, slots, { leaseMs: LEASE_MS, dir: (id) => join(o.runsDir, id) }));
      if (!claimed) return;
      void start(claimed.job, claimed.run);
    }
  };

  // After a restart: runs this machine held are watched again, finished or marked lost.
  const recover = () => {
    for (const run of db.jobs.running()) {
      const job = db.jobs.get(run.jobId);
      const lease = db.jobs.lease(run.jobId);
      if (!job || (lease && lease.holder !== o.holder)) continue;
      const s = launcher.state(run.dir, run.tmuxSession);
      if (s.state === "running") {
        db.jobs.heartbeat(run.id, LEASE_MS);
        active.set(run.id, { job, run, beatAt: Date.now() });
      } else if (s.state === "exited") void finishExited(job, run, s.exitCode);
      else end(job, run, { ok: false, error: "The daemon restarted and the run was gone (lost)" }, { lost: true, exitCode: 137 });
    }
  };

  // Leases that ran out: the run is lost unless this daemon still watches it (then it's renewed).
  // Closes sessions whose run finished more than KEEP_SESSION_MS ago. Sessions no run of this db knows are left alone
  // (another FACTORY_HOME may share the socket).
  const closeFinished = (now = Date.now()) => {
    for (const session of launcher.sessions?.() ?? []) {
      const run = db.jobs.runBySession(session);
      if (!run || run.outcome === "running" || active.has(run.id) || busy.has(run.id)) continue;
      if ((run.finishedAt ?? 0) <= now - KEEP_SESSION_MS) launcher.kill(session);
    }
  };

  const reap = () => {
    for (const lease of db.jobs.expiredLeases()) {
      if (active.has(lease.runId) || busy.has(lease.runId)) {
        db.jobs.heartbeat(lease.runId, LEASE_MS);
        continue;
      }
      const job = db.jobs.get(lease.jobId);
      const run = db.jobs.getRun(lease.runId);
      if (!job || !run) continue;
      if (run.tmuxSession) launcher.kill(run.tmuxSession);
      end(job, run, { ok: false, error: "Its lease ran out (lost)" }, { lost: true, exitCode: 137 });
      log.append({ kind: "lease.expired", source: "runner", projectId: job.projectId, jobId: job.id, runId: run.id });
    }
  };

  return {
    tick: () => {
      if (stopped) return;
      poll();
      claim();
    },
    stop: () => {
      stopped = true;
    },
    recover,
    reap,
    closeFinished,
    active: () => [...active.values()].map((a) => a.run),
    // Stops one job's running agent run (you stopped it): the next poll finds it lost.
    killJob: (jobId: string) => {
      for (const a of active.values()) if (a.job.id === jobId && a.run.tmuxSession) launcher.kill(a.run.tmuxSession);
    },
    // Stops a work's agent runs: their tmux sessions end, so the next poll finds them lost.
    killWork: (workId: string) => {
      for (const a of active.values()) if (a.job.workId === workId && a.run.tmuxSession) launcher.kill(a.run.tmuxSession);
    },
  };
}

export type Runner = ReturnType<typeof createRunner>;
