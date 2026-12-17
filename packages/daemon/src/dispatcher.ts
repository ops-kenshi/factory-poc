// The dispatcher (plan "Daemon → Dispatcher"): reads the event log from its cursor and turns each event into actions.
// `rules` is pure (it asks a Snapshot, never the db), so it can be tested; `createDispatcher` applies the actions and
// moves the cursor in one transaction per event, so each event is handled once. It is the only code that creates jobs,
// and each action it takes is itself an event.
import {
  type Card,
  type FactoryEvent,
  intakeStatuses,
  isTriage,
  type Job,
  KNOWLEDGE_JOB_TYPES,
  type KnowledgeActor,
  type KnowledgeChange,
  type KnowledgeDraft,
  type KnowledgeEntry,
  learnDrafts,
  type NewEvent,
  PRUNE_MIN,
  pruneDrafts,
  type Settings,
  STAGES,
  type StageName,
  type StageState,
  validateLearn,
  validatePrune,
  validateWorkCreation,
  type Work,
  type WorkCreation,
  type WorkStatus,
} from "@factory/core";
import { type Db, KnowledgeConflict, type NewJob } from "@factory/db";
import type { EventLog } from "./event-log.ts";

export const CURSOR = "dispatcher";
export const AGENT_MAX_ATTEMPTS = 2;
export const SHELL_MAX_ATTEMPTS = 3;
// After the worktree is ready, each agent stage queues the next.
const NEXT: Record<string, StageName | "done"> = {
  worktree: "planning",
  planning: "development",
  development: "testing",
  testing: "delivery",
  delivery: "done",
};
// Jobs that are a stage of the work, and the ones among them that run Claude.
const STAGE_JOBS = new Set<string>(["planning", "development", "testing", "delivery"]);
const AGENT_STAGES = new Set<string>(["planning", "development", "testing"]);
const LABEL: Record<string, string> = {
  "tracker.move": "Moving the cards",
  worktree: "The worktree",
  planning: "Planning",
  development: "Development",
  testing: "Testing",
  delivery: "Delivery",
};
// Waits before retry n (1-based).
export const RETRY_DELAYS_MS = [30_000, 120_000, 600_000];

// How often the prune timer asks which scopes are due.
export const PRUNE_CHECK_MS = 86_400_000;
const PRUNE_TIMER = "prune-check";

// A scope of the knowledge store, for deciding whether to prune it.
export interface PruneScope {
  // "global" or a project's id.
  scope: string;
  // The project its job is filed under, whose settings and model count.
  projectId: string;
  // Entries the pruner may touch.
  unpinned: number;
  // When it was last pruned; never: when its oldest such entry was made.
  since: number;
  running: boolean;
}

export interface Snapshot {
  settings(projectId: string): Settings | null;
  candidates(projectId: string, o: { includeTriaged: boolean }): Card[];
  openJobs(projectId: string, type: string): Job[];
  job(id: string): Job | null;
  inLiveWork(projectId: string, cardId: string): boolean;
  // A card's status as last synced.
  cardStatus(projectId: string, cardId: string): string | null;
  // Whether a card has a tag: as last synced, or put on by factory since.
  cardTagged(projectId: string, cardId: string, tag: string): boolean;
  work(id: string): Work | null;
  workJobs(workId: string): Job[];
  // The active entries of the global scope and a project's.
  knowledge(projectId: string): KnowledgeEntry[];
  // Knowledge changes that wait for you or were turned down.
  decided(projectId: string): KnowledgeChange[];
  pruneScopes(): PruneScope[];
}

export type Action =
  | { kind: "enqueue"; job: NewJob }
  | { kind: "createWorks"; projectId: string; runId: string | null; output: WorkCreation; cards: { id: string; dateUpdated: number }[] }
  | { kind: "jobState"; jobId: string; state: Job["state"]; notBefore?: number; lastError?: string | null; resetAttempts?: boolean; event?: NewEvent }
  | { kind: "timer"; key: string; fireAt: number; payload: Record<string, unknown> }
  | { kind: "markCardChanged"; projectId: string; cardId: string }
  | { kind: "createStages"; workId: string }
  | { kind: "workStatus"; workId: string; status: WorkStatus; reason?: string | null; event?: NewEvent }
  | { kind: "stage"; workId: string; name: StageName; state: StageState }
  | { kind: "cancelWork"; workId: string }
  // `seen`: entries a work showed again. `reviewed`: entries the pruner looked at.
  | { kind: "knowledge"; actor: KnowledgeActor; drafts: KnowledgeDraft[]; seen: string[]; reviewed: string[] }
  // A snapshot at the newest footprint (before a go: restoring it undoes what the run changes on ClickUp).
  | { kind: "snapshot"; projectId: string; name: string; workId: string };

// `round`: set once a work was planned again (the event's seq), so its stages get new jobs.
const stageJob = (w: Work, type: string, seq: number, payload: { round?: number; note?: string; why?: string } = {}): Action => ({
  kind: "enqueue",
  job: {
    projectId: w.projectId,
    type,
    workId: w.id,
    maxAttempts: AGENT_STAGES.has(type) ? AGENT_MAX_ATTEMPTS : SHELL_MAX_ATTEMPTS,
    dedupeKey: `${type}:${w.id}:r1${payload.round ? `:${payload.round}` : ""}`,
    payload,
    createdByEvent: seq,
  },
});

// What a finished job of a work leads to.
function afterSuccess(job: Job, w: Work, seq: number): Action[] {
  const out: Action[] = [];
  if (STAGE_JOBS.has(job.type)) out.push({ kind: "stage", workId: w.id, name: job.type as StageName, state: "passed" });
  const next = NEXT[job.type];
  if (next === "done") {
    out.push({ kind: "workStatus", workId: w.id, status: "delivered", event: { kind: "work.delivered", source: "dispatcher" } });
  } else if (next) out.push(stageJob(w, next, seq, typeof job.payload.round === "number" ? { round: job.payload.round } : {}));
  return out;
}

// A finished or stuck work may have taught something: learned from once for each.
function learn(e: FactoryEvent, snap: Snapshot, outcome: "delivered" | "stuck"): Action[] {
  const w = e.workId ? snap.work(e.workId) : null;
  if (!w || !snap.settings(w.projectId)?.knowledge.learn) return [];
  return [
    {
      kind: "enqueue",
      job: { projectId: w.projectId, type: "learn", workId: w.id, maxAttempts: AGENT_MAX_ATTEMPTS, dedupeKey: `learn:${w.id}:${outcome}`, payload: { outcome }, createdByEvent: e.seq },
    },
  ];
}

const pruneJob = (s: PruneScope, seq: number): Action => ({
  kind: "enqueue",
  job: { projectId: s.projectId, type: "prune", maxAttempts: AGENT_MAX_ATTEMPTS, dedupeKey: `prune:${s.scope}:${seq}`, payload: { scope: s.scope }, createdByEvent: seq },
});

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

    case "card.gone":
    case "card.upserted": {
      if (!e.projectId || !e.cardId || !snap.inLiveWork(e.projectId, e.cardId)) return [];
      // A status move (factory's own, or someone dragging the card) doesn't change what the work is about.
      if ((e.payload as { change?: string }).change === "status") return [];
      return [{ kind: "markCardChanged", projectId: e.projectId, cardId: e.cardId }];
    }

    case "work_creation.proposed": {
      const p = e.payload as { output?: unknown; cards?: { id: string; dateUpdated: number }[] };
      if (!e.projectId || !p.cards) return [];
      // Checked by the runner already; checked again here, since this is what writes works.
      const v = validateWorkCreation(p.output, p.cards.map((c) => c.id));
      if (!v.ok) return [];
      const acts: Action[] = [{ kind: "createWorks", projectId: e.projectId, runId: e.runId, output: v.value, cards: p.cards }];
      // Cards grouping couldn't take for lack of information get the tag and a comment saying what's missing.
      const tag = snap.settings(e.projectId)?.triage.needsInfoTag.trim();
      const lacking = v.value.needs_human.flatMap((n) => n.card_ids.map((id) => ({ id, question: n.question })));
      if (tag && lacking.length) {
        acts.push({
          kind: "enqueue",
          job: { projectId: e.projectId, type: "tracker.needs-info", maxAttempts: SHELL_MAX_ATTEMPTS, dedupeKey: `tracker.needs-info:${e.seq}`, payload: { tag, cards: lacking }, createdByEvent: e.seq },
        });
      }
      return acts;
    }

    // A new work's cards that came from triage move to "ready for ai".
    // A new work's cards that came from triage move to "ready for ai"; a "needs more info" tag comes off its cards.
    case "work.created": {
      const w = e.workId ? snap.work(e.workId) : null;
      const settings = w ? snap.settings(w.projectId) : null;
      if (!w || !settings) return [];
      const acts: Action[] = [];
      const fromTriage = w.cards.some((c) => {
        const status = snap.cardStatus(w.projectId, c.cardId);
        return status !== null && isTriage(settings, status);
      });
      if (fromTriage && settings.statuses["ready for ai"]) {
        acts.push({
          kind: "enqueue",
          job: { projectId: w.projectId, type: "tracker.move", workId: w.id, maxAttempts: SHELL_MAX_ATTEMPTS, dedupeKey: `tracker.move:${w.id}:ready for ai`, payload: { to: "ready for ai" }, createdByEvent: e.seq },
        });
      }
      const tag = settings.triage.needsInfoTag.trim();
      if (tag && w.cards.some((c) => snap.cardTagged(w.projectId, c.cardId, tag))) {
        acts.push({
          kind: "enqueue",
          job: { projectId: w.projectId, type: "tracker.untag", workId: w.id, maxAttempts: SHELL_MAX_ATTEMPTS, dedupeKey: `tracker.untag:${w.id}`, payload: { tag }, createdByEvent: e.seq },
        });
      }
      return acts;
    }

    case "work.go_requested": {
      const w = e.workId ? snap.work(e.workId) : null;
      if (!w || w.status !== "pending") return [];
      return [
        { kind: "snapshot", projectId: w.projectId, name: `before go WO-${w.number}`, workId: w.id },
        { kind: "createStages", workId: w.id },
        { kind: "workStatus", workId: w.id, status: "active", event: { kind: "work.started", source: "dispatcher" } },
        {
          kind: "enqueue",
          job: { projectId: w.projectId, type: "tracker.move", workId: w.id, maxAttempts: SHELL_MAX_ATTEMPTS, dedupeKey: `tracker.move:${w.id}:ai working`, payload: { to: "ai working" }, createdByEvent: e.seq },
        },
        stageJob(w, "worktree", e.seq),
      ];
    }

    // A stuck work, planned again: every stage from Planning on, in the same worktree, with what's known by now.
    case "work.replan_requested": {
      const w = e.workId ? snap.work(e.workId) : null;
      if (!w || w.status !== "waiting" || !w.worktreePath) return [];
      const jobs = snap.workJobs(w.id).filter((j) => STAGE_JOBS.has(j.type));
      const why = jobs.filter((j) => j.state === "failed").at(-1)?.lastError ?? w.waitingReason ?? "";
      const note = typeof e.payload.note === "string" ? e.payload.note : "";
      return [
        ...jobs.filter((j) => j.state !== "succeeded" && j.state !== "cancelled").map((j): Action => ({ kind: "jobState", jobId: j.id, state: "cancelled" })),
        ...STAGES.map((name): Action => ({ kind: "stage", workId: w.id, name, state: "pending" })),
        { kind: "workStatus", workId: w.id, status: "active", event: { kind: "work.replanned", source: "dispatcher" } },
        stageJob(w, "planning", e.seq, { round: e.seq, note, why }),
      ];
    }

    case "work.cancel_requested": {
      const w = e.workId ? snap.work(e.workId) : null;
      if (!w || w.status === "delivered" || w.status === "cancelled") return [];
      return [{ kind: "cancelWork", workId: w.id }, { kind: "workStatus", workId: w.id, status: "cancelled", event: { kind: "work.cancelled", source: "dispatcher" } }];
    }

    case "work.delivered":
      return learn(e, snap, "delivered");
    case "work.waiting":
      return learn(e, snap, "stuck");

    // What a learn or prune run answered: checked by the runner already, and again here against the entries as they are.
    case "knowledge.proposed": {
      const p = e.payload as { by?: string; scope?: string; output?: unknown; full?: string[] };
      const settings = e.projectId ? snap.settings(e.projectId) : null;
      if (!e.projectId || !settings || !p.full) return [];
      const entries = snap.knowledge(e.projectId);
      if (p.by === "learn") {
        const o = { entries, full: p.full, projectId: e.projectId, settings, decided: snap.decided(e.projectId) };
        const v = validateLearn(p.output, o);
        return v.ok ? [{ kind: "knowledge", actor: "learn", drafts: learnDrafts(v.value, o), seen: v.value.confirm, reviewed: [] }] : [];
      }
      const scope = p.scope === "global" ? null : p.scope;
      const mine = entries.filter((x) => x.projectId === scope && p.full!.includes(x.id));
      const v = validatePrune(p.output, mine);
      return v.ok ? [{ kind: "knowledge", actor: "prune", drafts: pruneDrafts(v.value, mine), seen: [], reviewed: p.full }] : [];
    }

    // Looks at once on start (the machine may have been off), then daily.
    case "daemon.started":
      return [{ kind: "timer", key: PRUNE_TIMER, fireAt: now, payload: { kind: PRUNE_TIMER } }];

    case "knowledge.prune_requested": {
      const s = snap.pruneScopes().find((x) => x.scope === e.payload.scope);
      return s && !s.running && s.unpinned ? [pruneJob(s, e.seq)] : [];
    }

    case "run.started": {
      const job = e.jobId ? snap.job(e.jobId) : null;
      if (!job?.workId || !STAGE_JOBS.has(job.type)) return [];
      return [{ kind: "stage", workId: job.workId, name: job.type as StageName, state: "running" }];
    }

    case "run.succeeded": {
      const job = e.jobId ? snap.job(e.jobId) : null;
      if (!job || job.state !== "leased") return [];
      const done: Action = { kind: "jobState", jobId: job.id, state: "succeeded", event: { kind: "job.succeeded", source: "dispatcher" } };
      const w = job.workId ? snap.work(job.workId) : null;
      if (!w || w.status !== "active") return [done];
      return [done, ...afterSuccess(job, w, e.seq)];
    }

    case "run.failed": {
      const job = e.jobId ? snap.job(e.jobId) : null;
      if (!job || job.state !== "leased") return [];
      const error = typeof e.payload.error === "string" ? e.payload.error : "the run failed";
      if (job.attempts < job.maxAttempts && e.payload.final !== true) {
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
      const failed: Action[] = [
        { kind: "jobState", jobId: job.id, state: "failed", lastError: error, event: { kind: "job.failed", source: "dispatcher", payload: { error } } },
      ];
      const w = job.workId && !KNOWLEDGE_JOB_TYPES.includes(job.type) ? snap.work(job.workId) : null;
      if (w && w.status === "active") {
        if (STAGE_JOBS.has(job.type)) failed.push({ kind: "stage", workId: w.id, name: job.type as StageName, state: "failed" });
        failed.push({
          kind: "workStatus",
          workId: w.id,
          status: "waiting",
          reason: `${LABEL[job.type] ?? job.type} failed: ${error.split("\n")[0]}`,
          event: { kind: "work.waiting", source: "dispatcher", payload: { error } },
        });
      }
      return failed;
    }

    case "timer.fired": {
      if (e.payload.kind === PRUNE_TIMER) {
        const due = snap.pruneScopes().filter((s) => {
          const k = snap.settings(s.projectId)?.knowledge;
          return k?.prune && !s.running && s.unpinned >= PRUNE_MIN && now - s.since >= k.pruneEveryDays * 86_400_000;
        });
        return [{ kind: "timer", key: PRUNE_TIMER, fireAt: now + PRUNE_CHECK_MS, payload: { kind: PRUNE_TIMER } }, ...due.map((s) => pruneJob(s, e.seq))];
      }
      if (e.payload.kind !== "retry" || typeof e.payload.jobId !== "string") return [];
      const job = snap.job(e.payload.jobId);
      if (!job || job.state !== "waiting") return [];
      return [{ kind: "jobState", jobId: job.id, state: "queued", notBefore: now }];
    }

    case "job.retry_requested": {
      const job = e.jobId ? snap.job(e.jobId) : null;
      if (!job || job.state !== "failed") return [];
      const w = job.workId && !KNOWLEDGE_JOB_TYPES.includes(job.type) ? snap.work(job.workId) : null;
      if (w && w.status === "cancelled") return [];
      return [
        { kind: "jobState", jobId: job.id, state: "queued", notBefore: now, resetAttempts: true },
        ...(w?.status === "waiting" ? [{ kind: "workStatus", workId: w.id, status: "active", event: { kind: "work.resumed", source: "dispatcher" } } as Action] : []),
      ];
    }

    default:
      return [];
  }
}

export function dbSnapshot(db: Db): Snapshot {
  return {
    settings: (id) => (db.projects.get(id) ? db.settings.get(id) : null),
    candidates: (id, o) => db.cards.candidates(id, intakeStatuses(db.settings.get(id)), o),
    openJobs: (id, type) => db.jobs.open(id, type),
    job: (id) => db.jobs.get(id),
    inLiveWork: (projectId, cardId) => db.cards.get(projectId, cardId)?.workNumber != null,
    cardStatus: (projectId, cardId) => db.cards.get(projectId, cardId)?.status ?? null,
    cardTagged: (projectId, cardId, tag) =>
      ((db.cards.raw(projectId, cardId)?.tags ?? []) as { name: string }[]).some((t) => t.name.toLowerCase() === tag.toLowerCase()) ||
      db.footprints.tagged(projectId, cardId, tag),
    work: (id) => db.works.get(id),
    workJobs: (id) => db.jobs.ofWork(id),
    knowledge: (projectId) => db.knowledge.list(projectId).filter((e) => !e.archived),
    decided: (projectId) => db.knowledge.decided(projectId),
    pruneScopes: () => {
      const projects = db.projects.list();
      const active = db.works.lastActiveProject() ?? projects[0]?.id;
      if (!active) return [];
      return [null, ...projects.map((p) => p.id)].map((id) => {
        const projectId = id ?? active;
        const scope = id ?? "global";
        const open = db.knowledge.list(id).filter((e) => e.projectId === id && !e.archived && !e.pinned);
        return {
          scope,
          projectId,
          unpinned: open.length,
          since: db.jobs.lastPrune(scope) ?? Math.min(...open.map((e) => e.createdAt)),
          running: projects.some((p) => db.jobs.open(p.id, "prune").some((j) => j.payload.scope === scope)),
        };
      });
    },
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
      case "createStages":
        db.works.createStages(a.workId);
        break;
      case "workStatus":
        db.works.setStatus(a.workId, a.status, a.reason ?? null);
        if (a.event) emit({ ...a.event, workId: a.workId });
        break;
      case "stage":
        db.works.setStage(a.workId, a.name, a.state);
        break;
      case "snapshot": {
        const s = db.footprints.snapshots.create({ projectId: a.projectId, name: a.name, seq: db.footprints.head(a.projectId), auto: true, workId: a.workId });
        emit({ kind: "snapshot.created", source: "dispatcher", workId: a.workId, payload: { id: s.id, name: s.name, seq: s.seq } });
        break;
      }
      case "knowledge": {
        const who = { actor: a.actor, workId: e.workId, runId: e.runId };
        for (const d of a.drafts) {
          try {
            db.knowledge.write(d, who);
          } catch (err) {
            // It changed meanwhile: that one is left as it is.
            if (!(err instanceof KnowledgeConflict)) throw err;
          }
        }
        db.knowledge.seen(a.seen);
        db.knowledge.reviewed(a.reviewed);
        emit({ kind: "knowledge.changed", source: "dispatcher", workId: e.workId, runId: e.runId, payload: { by: a.actor, changes: a.drafts.length, proposed: a.drafts.filter((d) => d.proposed).length } });
        break;
      }
      case "cancelWork":
        for (const j of db.jobs.ofWork(a.workId)) {
          if (j.state === "queued" || j.state === "leased" || j.state === "waiting") db.jobs.setState(j.id, "cancelled");
        }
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
