// The dispatcher (plan "Daemon → Dispatcher"): reads the event log from its cursor and turns each event into actions.
// `rules` is pure (it asks a Snapshot, never the db), so it can be tested; `createDispatcher` applies the actions and
// moves the cursor in one transaction per event, so each event is handled once. It is the only code that creates jobs,
// and each action it takes is itself an event.
import { type Card, type FactoryEvent, type Job, type NewEvent, type Settings, validateWorkCreation, type WorkCreation } from "@factory/core";
import type { Db, NewJob } from "@factory/db";
import type { EventLog } from "./event-log.ts";

export const CURSOR = "dispatcher";
export const AGENT_MAX_ATTEMPTS = 2;
// Waits before retry n (1-based).
export const RETRY_DELAYS_MS = [30_000, 120_000, 600_000];

export interface Snapshot {
  settings(projectId: string): Settings | null;
  candidates(projectId: string, o: { includeTriaged: boolean }): Card[];
  openJobs(projectId: string, type: string): Job[];
  job(id: string): Job | null;
  inLiveWork(projectId: string, cardId: string): boolean;
}

export type Action =
  | { kind: "enqueue"; job: NewJob }
  | { kind: "createWorks"; projectId: string; runId: string | null; output: WorkCreation; cards: { id: string; dateUpdated: number }[] }
  | { kind: "jobState"; jobId: string; state: Job["state"]; notBefore?: number; lastError?: string | null; resetAttempts?: boolean; event?: NewEvent }
  | { kind: "timer"; key: string; fireAt: number; payload: Record<string, unknown> }
  | { kind: "markCardChanged"; projectId: string; cardId: string };

// The key that keeps work creation from running twice on the same cards as they are.
export const cardSetKey = (cards: { id: string; dateUpdated: number }[]) =>
  new Bun.CryptoHasher("sha256")
    .update(
      cards
        .map((c) => `${c.id}@${c.dateUpdated}`)
        .sort()
        .join(","),
    )
    .digest("hex")
    .slice(0, 16);

function workCreation(e: FactoryEvent, snap: Snapshot, includeTriaged: boolean): Action[] {
  const projectId = e.projectId;
  if (!projectId) return [];
  const settings = snap.settings(projectId);
  if (!settings?.statuses["ready for ai"]) return [];
  if (snap.openJobs(projectId, "work-creation").length) return [];
  const cards = snap.candidates(projectId, { includeTriaged }).map((c) => ({ id: c.id, dateUpdated: c.dateUpdated }));
  if (!cards.length) return [];
  // A requested regroup always runs; otherwise the same cards as they are run once.
  const key = `work-creation:${projectId}:${cardSetKey(cards)}${includeTriaged ? `:req${e.seq}` : ""}`;
  return [
    {
      kind: "enqueue",
      job: { projectId, type: "work-creation", maxAttempts: AGENT_MAX_ATTEMPTS, dedupeKey: key, payload: { cards }, createdByEvent: e.seq },
    },
  ];
}

export function rules(e: FactoryEvent, snap: Snapshot, now = Date.now()): Action[] {
  switch (e.kind) {
    case "sync.finished":
    case "settings.changed":
      return workCreation(e, snap, false);

    case "work_creation.requested":
      return workCreation(e, snap, true);

    case "card.upserted": {
      if (!e.projectId || !e.cardId || !snap.inLiveWork(e.projectId, e.cardId)) return [];
      return [{ kind: "markCardChanged", projectId: e.projectId, cardId: e.cardId }];
    }

    case "work_creation.proposed": {
      const p = e.payload as { output?: unknown; cards?: { id: string; dateUpdated: number }[] };
      if (!e.projectId || !p.cards) return [];
      // Checked by the runner already; checked again here, since this is what writes works.
      const v = validateWorkCreation(p.output, p.cards.map((c) => c.id));
      if (!v.ok) return [];
      return [{ kind: "createWorks", projectId: e.projectId, runId: e.runId, output: v.value, cards: p.cards }];
    }

    case "run.succeeded": {
      const job = e.jobId ? snap.job(e.jobId) : null;
      if (!job || job.state !== "leased") return [];
      return [{ kind: "jobState", jobId: job.id, state: "succeeded", event: { kind: "job.succeeded", source: "dispatcher" } }];
    }

    case "run.failed": {
      const job = e.jobId ? snap.job(e.jobId) : null;
      if (!job || job.state !== "leased") return [];
      const error = typeof e.payload.error === "string" ? e.payload.error : "the run failed";
      if (job.attempts < job.maxAttempts) {
        const delay = RETRY_DELAYS_MS[Math.min(job.attempts, RETRY_DELAYS_MS.length) - 1]!;
        return [
          {
            kind: "jobState",
            jobId: job.id,
            state: "waiting",
            lastError: error,
            event: { kind: "job.retry_scheduled", source: "dispatcher", payload: { inMs: delay, attempt: job.attempts + 1 } },
          },
          { kind: "timer", key: `retry:${job.id}`, fireAt: now + delay, payload: { kind: "retry", jobId: job.id } },
        ];
      }
      return [{ kind: "jobState", jobId: job.id, state: "failed", lastError: error, event: { kind: "job.failed", source: "dispatcher", payload: { error } } }];
    }

    case "timer.fired": {
      if (e.payload.kind !== "retry" || typeof e.payload.jobId !== "string") return [];
      const job = snap.job(e.payload.jobId);
      if (!job || job.state !== "waiting") return [];
      return [{ kind: "jobState", jobId: job.id, state: "queued", notBefore: now }];
    }

    case "job.retry_requested": {
      const job = e.jobId ? snap.job(e.jobId) : null;
      if (!job || job.state !== "failed") return [];
      return [{ kind: "jobState", jobId: job.id, state: "queued", notBefore: now, resetAttempts: true }];
    }

    default:
      return [];
  }
}

export function dbSnapshot(db: Db): Snapshot {
  return {
    settings: (id) => (db.projects.get(id) ? db.settings.get(id) : null),
    candidates: (id, o) => {
      const status = db.settings.get(id).statuses["ready for ai"];
      return status ? db.cards.candidates(id, status, o) : [];
    },
    openJobs: (id, type) => db.jobs.open(id, type),
    job: (id) => db.jobs.get(id),
    inLiveWork: (projectId, cardId) => db.cards.get(projectId, cardId)?.workNumber != null,
  };
}

// Applies the actions for one event. Runs inside the dispatcher's transaction.
function apply(db: Db, log: EventLog, e: FactoryEvent, actions: Action[]): void {
  const emit = (ev: NewEvent) => log.append({ projectId: e.projectId, ...ev });
  for (const a of actions) {
    switch (a.kind) {
      case "enqueue": {
        const job = db.jobs.enqueue(a.job);
        if (job) emit({ kind: "job.enqueued", source: "dispatcher", jobId: job.id, payload: { type: job.type } });
        break;
      }
      case "createWorks": {
        const dates = new Map(a.cards.map((c) => [c.id, c.dateUpdated]));
        const text = (ids: string[]) =>
          ids
            .map((id) => {
              const raw = db.cards.raw(a.projectId, id);
              return raw ? `${String(raw.name ?? id)} (${id})` : id;
            })
            .join("\n");
        for (const w of a.output.works) {
          const work = db.works.create(a.projectId, {
            title: w.title,
            summary: w.summary,
            rationale: w.rationale,
            cards: w.cards.map((c) => ({ cardId: c.id, part: c.part })),
            createdByRun: a.runId,
            contextSnapshot: text(w.cards.map((c) => c.id)),
          });
          emit({ kind: "work.created", source: "dispatcher", workId: work.id, runId: a.runId, payload: { number: work.number, title: work.title } });
        }
        for (const i of a.output.ignored) db.cards.setTriage(a.projectId, i.card_id, "ignored", i.reason, dates.get(i.card_id) ?? 0);
        for (const n of a.output.needs_human) {
          for (const id of n.card_ids) db.cards.setTriage(a.projectId, id, "needs_human", n.question, dates.get(id) ?? 0);
        }
        break;
      }
      case "jobState":
        db.jobs.setState(a.jobId, a.state, { notBefore: a.notBefore, lastError: a.lastError, resetAttempts: a.resetAttempts });
        if (a.event) emit({ ...a.event, jobId: a.jobId });
        break;
      case "timer":
        db.timers.set({ kind: String(a.payload.kind ?? "timer"), key: a.key, fireAt: a.fireAt, payload: a.payload });
        break;
      case "markCardChanged":
        db.works.markCardChanged(a.projectId, a.cardId);
        break;
    }
  }
}

// Follows the event log: each new event goes through `rules`, then its actions are applied, then the cursor moves,
// all in one transaction. `onApplied` hears which events produced actions (the runner wakes on new jobs).
export function createDispatcher(db: Db, log: EventLog, o: { onApplied?: (e: FactoryEvent, actions: Action[]) => void } = {}) {
  const snap = dbSnapshot(db);
  let draining = false;
  let again = false;

  const drain = () => {
    if (draining) {
      again = true;
      return;
    }
    draining = true;
    try {
      do {
        again = false;
        for (;;) {
          const after = db.cursors.get(CURSOR);
          const batch = db.events.after(after, { limit: 100 });
          if (!batch.length) break;
          for (const e of batch) {
            let actions: Action[] = [];
            db.tx(() => {
              actions = rules(e, snap);
              apply(db, log, e, actions);
              db.cursors.set(CURSOR, e.seq);
            });
            if (actions.length) o.onApplied?.(e, actions);
          }
        }
      } while (again);
    } catch (err) {
      console.error(`[dispatcher] ${err instanceof Error ? err.stack : err}`);
    } finally {
      draining = false;
    }
  };

  const off = log.subscribe(() => queueMicrotask(drain));
  return {
    drain,
    stop: off,
  };
}
