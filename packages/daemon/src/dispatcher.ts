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
import { waitingWhy } from "./deps.ts";

export const CURSOR = "dispatcher";
export const AGENT_MAX_ATTEMPTS = 2;
export const SHELL_MAX_ATTEMPTS = 3;
// After the worktree is ready, each agent stage queues the next.
// `base`: the branch moved onto what the plan's dependencies call for.
const NEXT: Record<string, StageName | "base" | "done"> = {
  worktree: "planning",
  planning: "base",
  base: "development",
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
  base: "Moving the branch",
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

// How often delivered works' PRs are looked at, to clean a work up once its PR merges or closes.
export const PR_CHECK_MS = 10 * 60_000;
const PR_TIMER = "pr-check";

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
  // The project's works, newest first.
  works(projectId: string): Work[];
  workJobs(workId: string): Job[];
  // The active entries of the global scope and a project's.
  knowledge(projectId: string): KnowledgeEntry[];
  // Knowledge changes that wait for you or were turned down.
  decided(projectId: string): KnowledgeChange[];
  // What a work's runs have cost so far, in USD.
  spent(workId: string): number;
  pruneScopes(): PruneScope[];
  projectIds(): string[];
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
  // Ends one job's running Claude run (its tmux session); the run then fails as lost.
  | { kind: "stopJob"; jobId: string }
  | { kind: "deleteWork"; workId: string; event: NewEvent }
  // `seen`: entries a work showed again. `reviewed`: entries the pruner looked at.
  | { kind: "knowledge"; actor: KnowledgeActor; drafts: KnowledgeDraft[]; seen: string[]; reviewed: string[] }
  // A snapshot at the newest footprint (before a go: restoring it undoes what the run changes on ClickUp).
  | { kind: "snapshot"; projectId: string; name: string; workId: string }
  | { kind: "prClosed"; workId: string; state: "MERGED" | "CLOSED" }
  | { kind: "cleaned"; workId: string };

// `round`: set once a work was planned again (the event's seq), so its stages get new jobs. `again`: a blocked step
// tried again (the event's seq); only that job is new, and it isn't carried on.
const stageJob = (w: Work, type: string, seq: number, payload: { round?: number; note?: string; why?: string; again?: number } = {}): Action => ({
  kind: "enqueue",
  job: {
    projectId: w.projectId,
    type,
    workId: w.id,
    maxAttempts: AGENT_STAGES.has(type) ? AGENT_MAX_ATTEMPTS : SHELL_MAX_ATTEMPTS,
    dedupeKey: `${type}:${w.id}:r1${payload.round ? `:${payload.round}` : ""}${payload.again ? `:a${payload.again}` : ""}`,
    payload,
    createdByEvent: seq,
  },
});

// The reason a work waits on the works it builds on starts with this (docs/WORK_ORDERS.md "Blockers").
export const BLOCKED = "Blocked: ";
const isBlocked = (w: Work) => w.status === "waiting" && !!w.waitingReason?.startsWith(BLOCKED);
// The reason a work waits for you to approve what learn proposed for it starts with this. Deciding them carries it on.
export const APPROVAL = "Approval: ";
// The reason a work waits after you stopped its running stage (`s`). Its run's failure is then neither learned from
// nor retried; `g` retries the stage.
export const STOPPED = "Stopped: ";
const isStopped = (w: Work) => w.status === "waiting" && !!w.waitingReason?.startsWith(STOPPED);

// What a new plan is told about the commands its last run was refused.
export const refusedNote = (commands: string[]) =>
  [
    `These commands were refused: ${commands.map((c) => `\`${c}\``).join(", ")}. They need a person's approval, and runs go unattended, so trying them again ends the same.`,
    "Plan so no step needs them: use only the commands the prompt lists as allowed. A file they would make comes from the Generate section, which factory runs before Development. A check only a person can run goes in the PR for them, not in Testing.",
  ].join(" ");
const awaitsApproval = (w: Work) => w.status === "waiting" && !!w.waitingReason?.startsWith(APPROVAL);

// The WO numbers grouping may make a work depend on: the open works and the delivered ones.
const dependable = (snap: Snapshot, projectId: string) =>
  snap.works(projectId).filter((w) => w.status !== "cancelled").map((w) => w.number);

// Its dependencies whose works aren't delivered (nor seen merged).
function undeliveredDeps(snap: Snapshot, w: Work): { on: Work; reason: string }[] {
  return w.deps.flatMap((d) => {
    const on = snap.work(d.workId);
    return on && !d.mergedAt && on.status !== "delivered" ? [{ on, reason: d.reason }] : [];
  });
}

// Going: a snapshot to undo it by, its stages, the cards to "ai working", and its worktree.
const start = (w: Work, seq: number): Action[] => [
  { kind: "snapshot", projectId: w.projectId, name: `before go WO-${w.number}`, workId: w.id },
  { kind: "createStages", workId: w.id },
  { kind: "workStatus", workId: w.id, status: "active", event: { kind: "work.started", source: "dispatcher" } },
  {
    kind: "enqueue",
    job: { projectId: w.projectId, type: "tracker.move", workId: w.id, maxAttempts: SHELL_MAX_ATTEMPTS, dedupeKey: `tracker.move:${w.id}:ai working`, payload: { to: "ai working" }, createdByEvent: seq },
  },
  stageJob(w, "worktree", seq),
];

// A blocked work tries again where it stopped: never started, at its worktree, or at moving its branch after
// Planning. The job looks at the branches again and blocks it again if they still don't allow it.
function unblock(snap: Snapshot, w: Work, seq: number): Action[] {
  if (undeliveredDeps(snap, w).length) return [];
  const steps = snap.workJobs(w.id).filter((j) => j.type === "worktree" || j.type === "base");
  const last = steps.at(-1);
  if (!last) return start(w, seq);
  const round = typeof last.payload.round === "number" ? last.payload.round : undefined;
  return [
    { kind: "workStatus", workId: w.id, status: "active", event: { kind: "work.unblocked", source: "dispatcher" } },
    stageJob(w, last.type, seq, { ...(round ? { round } : {}), again: seq }),
  ];
}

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

// A delivered work whose PR factory still looks at.
const watchesPr = (w: Work) => w.status === "delivered" && !!w.prUrl && !w.prClosedAt && !w.cleanedAt;

// Cleaning a work up (docs/WORK_ORDERS.md "Cleaning up"): its worktree and local branch go once its PR merged or closed
// (`closed`: seen just now) or it was cancelled, and once no learn run of it is left to read its worktree's
// conversation. `ending`: the learn job that is ending now.
function cleanup(snap: Snapshot, w: Work | null, seq: number, o: { closed?: boolean; ending?: string } = {}): Action[] {
  if (!w || w.cleanedAt || (!w.worktreePath && !w.branch)) return [];
  if (!(w.status === "cancelled" || (w.status === "delivered" && (o.closed || w.prClosedAt)))) return [];
  const learning = snap.workJobs(w.id).some((j) => j.type === "learn" && j.id !== o.ending && (j.state === "queued" || j.state === "leased" || j.state === "waiting"));
  if (learning) return [];
  return [{ kind: "enqueue", job: { projectId: w.projectId, type: "cleanup", workId: w.id, maxAttempts: SHELL_MAX_ATTEMPTS, dedupeKey: `cleanup:${w.id}`, payload: {}, createdByEvent: seq } }];
}

// Recovering from a failed stage on its own (docs/WORK_ORDERS.md "Recovering"): learn from the failure first, so what it
// finds (a setup step, the test command) is in place for what comes next, then `then`. After a try left that's the retry;
// after the last one, a new plan, once per work. Learning off: straight to `then`.
type Then = { retry: string } | { replan: string };

const learnThen = (w: Work, job: Job, seq: number, then: Then, key: string): Action => ({
  kind: "enqueue",
  job: { projectId: w.projectId, type: "learn", workId: w.id, maxAttempts: AGENT_MAX_ATTEMPTS, dedupeKey: `learn:${w.id}:${key}`, payload: { outcome: "failed", step: job.type, then }, createdByEvent: seq },
});

// Planning again, told why: by you (`note`) or by factory after the last try failed (`auto`).
function replan(snap: Snapshot, w: Work, seq: number, o: { note: string; why?: string; auto?: boolean }): Action[] {
  const jobs = snap.workJobs(w.id).filter((j) => STAGE_JOBS.has(j.type));
  const why = o.why ?? jobs.filter((j) => j.state === "failed").at(-1)?.lastError ?? w.waitingReason ?? "";
  return [
    ...jobs.filter((j) => j.state !== "succeeded" && j.state !== "cancelled").map((j): Action => ({ kind: "jobState", jobId: j.id, state: "cancelled" })),
    ...STAGES.map((name): Action => ({ kind: "stage", workId: w.id, name, state: "pending" })),
    { kind: "workStatus", workId: w.id, status: "active", event: { kind: "work.replanned", source: "dispatcher", payload: o.auto ? { auto: true } : {} } },
    stageJob(w, "planning", seq, { round: seq, note: o.note, why, ...(o.auto ? { auto: true } : {}) }),
  ];
}

// Whether factory planned this work again on its own already.
const replannedOnce = (snap: Snapshot, w: Work) => snap.workJobs(w.id).some((j) => j.type === "planning" && j.payload.auto === true);

// A learn run for a failure ended: carry on with its `then`, unless what it proposed waits for you.
function afterLearn(snap: Snapshot, learnJob: Job, seq: number): Action[] {
  const then = learnJob.payload.then as Then | undefined;
  const w = learnJob.workId ? snap.work(learnJob.workId) : null;
  if (!then || !w || (w.status !== "active" && !awaitsApproval(w))) return [];
  const waits = snap.decided(w.projectId).filter((c) => c.state === "proposed" && c.workId === w.id);
  if (waits.length) {
    if (awaitsApproval(w)) return [];
    const what = waits.length === 1 ? `a change learn proposed (${waits[0]!.after.title})` : `${waits.length} changes learn proposed`;
    return [{ kind: "workStatus", workId: w.id, status: "waiting", reason: `${APPROVAL}${what} waits for you; it carries on once decided`, event: { kind: "work.needs_approval", source: "dispatcher", payload: { changes: waits.map((c) => c.id) } } }];
  }
  const resumed: Action[] = awaitsApproval(w) ? [{ kind: "workStatus", workId: w.id, status: "active", event: { kind: "work.resumed", source: "dispatcher" } }] : [];
  if ("retry" in then) {
    const job = snap.job(then.retry);
    if (!job || job.state !== "waiting") return resumed;
    return [...resumed, { kind: "jobState", jobId: job.id, state: "queued", notBefore: 0 }];
  }
  const failed = snap.job(then.replan);
  return replan(snap, w, seq, { note: "", why: failed?.lastError ?? undefined, auto: true });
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
  // No folder or list to read from: the cards in the db are a source's that isn't one any more.
  if (!settings.clickup.folderId && !settings.clickup.listIds.length) return [];
  // Automatic grouping turned off: only a regroup asked for (includeTriaged) groups.
  if (!includeTriaged && !settings.triage.autoGroup) return [];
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
    case "sync.finished": {
      // Works blocked on branches still in review are looked at again: factory doesn't hear of merges otherwise.
      const blocked = e.projectId ? snap.works(e.projectId).filter((x) => isBlocked(x) && !undeliveredDeps(snap, x).length) : [];
      return [...workCreation(e, snap, false), ...blocked.flatMap((x) => unblock(snap, x, e.seq))];
    }
    case "settings.changed":
      // A new folder or list: the full sync it starts groups the cards once it has them. Grouping now would use the
      // old source's cards, still in the db until that sync marks them gone.
      if (Array.isArray(e.payload.sections) && e.payload.sections.includes("clickup")) return [];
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
      const v = validateWorkCreation(p.output, p.cards.map((c) => c.id), dependable(snap, e.projectId));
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

    // You let a blocked work go on (a note on retry): it stacks the works it builds on (Work.stacks).
    case "work.unblock_requested": {
      const w = e.workId ? snap.work(e.workId) : null;
      return w && isBlocked(w) ? unblock(snap, w, e.seq) : [];
    }

    case "work.go_requested": {
      const w = e.workId ? snap.work(e.workId) : null;
      if (!w || w.status !== "pending") return [];
      // A work whose dependencies aren't delivered doesn't start: it waits, and starts when they are.
      const waits = undeliveredDeps(snap, w);
      if (waits.length) {
        const why = waitingWhy(w, waits);
        return [
          { kind: "workStatus", workId: w.id, status: "waiting", reason: `${BLOCKED}${why}`, event: { kind: "work.blocked", source: "dispatcher", payload: { why } } },
          {
            kind: "enqueue",
            job: { projectId: w.projectId, type: "tracker.blocked", workId: w.id, maxAttempts: SHELL_MAX_ATTEMPTS, dedupeKey: `tracker.blocked:${w.id}:${e.seq}`, payload: { why }, createdByEvent: e.seq },
          },
        ];
      }
      return start(w, e.seq);
    }

    // A stuck work, planned again: every stage from Planning on, in the same worktree, with what's known by now.
    case "work.replan_requested": {
      const w = e.workId ? snap.work(e.workId) : null;
      if (!w || w.status !== "waiting" || !w.worktreePath) return [];
      return replan(snap, w, e.seq, { note: typeof e.payload.note === "string" ? e.payload.note : "" });
    }

    case "work.stop_requested": {
      const w = e.workId ? snap.work(e.workId) : null;
      const job = w?.status === "active" ? snap.workJobs(w.id).find((j) => j.state === "leased" && AGENT_STAGES.has(j.type)) : undefined;
      if (!w || !job) return [];
      return [
        { kind: "stopJob", jobId: job.id },
        { kind: "workStatus", workId: w.id, status: "waiting", reason: `${STOPPED}you stopped ${job.type[0]!.toUpperCase()}${job.type.slice(1)}`, event: { kind: "work.stopped", source: "dispatcher", payload: { jobId: job.id } } },
      ];
    }

    case "work.cancel_requested": {
      const w = e.workId ? snap.work(e.workId) : null;
      if (!w || w.status === "delivered" || w.status === "cancelled") return [];
      return [{ kind: "cancelWork", workId: w.id }, { kind: "workStatus", workId: w.id, status: "cancelled", event: { kind: "work.cancelled", source: "dispatcher" } }];
    }

    case "work.delete_requested": {
      const w = e.workId ? snap.work(e.workId) : null;
      if (!w || w.status === "active") return [];
      return [{ kind: "deleteWork", workId: w.id, event: { kind: "work.deleted", source: "dispatcher", payload: { number: w.number, title: w.title } } }];
    }

    case "work.delivered": {
      const w = e.workId ? snap.work(e.workId) : null;
      const waiting = w ? snap.works(w.projectId).filter((x) => isBlocked(x) && x.deps.some((d) => d.workId === w.id)) : [];
      return [...learn(e, snap, "delivered"), ...waiting.flatMap((x) => unblock(snap, x, e.seq))];
    }
    case "work.waiting":
      return learn(e, snap, "stuck");

    case "work.cancelled":
      return cleanup(snap, e.workId ? snap.work(e.workId) : null, e.seq);

    // The pr-check job saw its PR merged or closed.
    case "work.pr_closed": {
      const w = e.workId ? snap.work(e.workId) : null;
      const state = e.payload.state === "MERGED" ? "MERGED" : "CLOSED";
      if (!w || w.prClosedAt) return [];
      return [{ kind: "prClosed", workId: w.id, state }, ...cleanup(snap, w, e.seq, { closed: true })];
    }

    case "work.cleaned_up":
      return e.workId && snap.work(e.workId) ? [{ kind: "cleaned", workId: e.workId }] : [];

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
      return [
        { kind: "timer", key: PRUNE_TIMER, fireAt: now, payload: { kind: PRUNE_TIMER } },
        { kind: "timer", key: PR_TIMER, fireAt: now, payload: { kind: PR_TIMER } },
      ];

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
      if (job.type === "learn") return [done, ...afterLearn(snap, job, e.seq), ...cleanup(snap, job.workId ? snap.work(job.workId) : null, e.seq, { ending: job.id })];
      const w = job.workId ? snap.work(job.workId) : null;
      if (!w || w.status !== "active") return [done];
      // The worktree or base job found the work can't go on yet (its dependencies): it waits, not stuck.
      if (typeof e.payload.blocked === "string") {
        const why = e.payload.blocked;
        return [done, { kind: "workStatus", workId: w.id, status: "waiting", reason: `${BLOCKED}${why}`, event: { kind: "work.blocked", source: "dispatcher", payload: { why } } }];
      }
      return [done, ...afterSuccess(job, w, e.seq)];
    }

    case "run.failed": {
      const job = e.jobId ? snap.job(e.jobId) : null;
      if (!job || job.state !== "leased") return [];
      const error = typeof e.payload.error === "string" ? e.payload.error : "the run failed";
      const w = job.workId && !KNOWLEDGE_JOB_TYPES.includes(job.type) ? snap.work(job.workId) : null;
      // You stopped it: it waits for you, as it is.
      if (w && isStopped(w)) {
        return [
          { kind: "jobState", jobId: job.id, state: "failed", lastError: "You stopped it", event: { kind: "job.failed", source: "dispatcher", payload: { error: "You stopped it", stopped: true } } },
          ...(STAGE_JOBS.has(job.type) ? [{ kind: "stage", workId: w.id, name: job.type as StageName, state: "failed" } as Action] : []),
        ];
      }
      // A stage that ran Claude: factory recovers on its own.
      const recovers = !!w && w.status === "active" && AGENT_STAGES.has(job.type);
      const learns = recovers && !!snap.settings(w.projectId)?.knowledge.learn;
      // A refused command would be refused again on a retry: it goes straight to a new plan that does without it, told
      // which commands. Only when that plan is refused too does the work wait for you to allow one.
      const refused = Array.isArray(e.payload.refused) ? e.payload.refused.filter((c): c is string => typeof c === "string") : [];
      const lastError = refused.length ? `${error}\n\n${refusedNote(refused)}` : error;
      if (job.attempts < job.maxAttempts && e.payload.final !== true && !refused.length) {
        // Learn first; the retry is queued when it ends.
        if (learns) {
          return [
            { kind: "jobState", jobId: job.id, state: "waiting", lastError: error, event: { kind: "job.retry_scheduled", source: "dispatcher", payload: { after: "learn", attempt: job.attempts + 1 } } },
            learnThen(w, job, e.seq, { retry: job.id }, `retry:${job.id}:${job.attempts}`),
          ];
        }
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
        { kind: "jobState", jobId: job.id, state: "failed", lastError, event: { kind: "job.failed", source: "dispatcher", payload: { error } } },
      ];
      // A learn run for a failure that failed itself: what it was to lead to goes on without it.
      if (job.type === "learn") return [...failed, ...afterLearn(snap, job, e.seq), ...cleanup(snap, job.workId ? snap.work(job.workId) : null, e.seq, { ending: job.id })];
      if (w && w.status === "active") {
        if (STAGE_JOBS.has(job.type)) failed.push({ kind: "stage", workId: w.id, name: job.type as StageName, state: "failed" });
        // Out of tries: a new plan, told why, once per work and while its budget lasts. Then it's yours.
        const budget = w.budget?.usd ?? null;
        if (recovers && w.worktreePath && !replannedOnce(snap, w) && (budget === null || snap.spent(w.id) < budget)) {
          if (learns) return [...failed, learnThen(w, job, e.seq, { replan: job.id }, `replan:${job.id}`)];
          return [...failed, ...replan(snap, w, e.seq, { note: "", why: lastError, auto: true })];
        }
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
      // Each project with PRs to look at gets one pr-check job, unless one is still open.
      if (e.payload.kind === PR_TIMER) {
        const due = snap.projectIds().filter((id) => snap.works(id).some(watchesPr) && !snap.openJobs(id, "pr-check").length);
        return [
          { kind: "timer", key: PR_TIMER, fireAt: now + PR_CHECK_MS, payload: { kind: PR_TIMER } },
          ...due.map((projectId): Action => ({ kind: "enqueue", job: { projectId, type: "pr-check", maxAttempts: 1, dedupeKey: `pr-check:${projectId}:${e.seq}`, payload: {}, createdByEvent: e.seq } })),
        ];
      }
      if (e.payload.kind !== "retry" || typeof e.payload.jobId !== "string") return [];
      const job = snap.job(e.payload.jobId);
      if (!job || job.state !== "waiting") return [];
      return [{ kind: "jobState", jobId: job.id, state: "queued", notBefore: now }];
    }

    // You approved or turned down a change: works held for it carry on once nothing of theirs waits.
    case "knowledge.changed": {
      if (!e.projectId) return [];
      return snap.works(e.projectId).filter(awaitsApproval).flatMap((w) => {
        const learnJob = snap.workJobs(w.id).filter((j) => j.type === "learn" && j.payload.then && (j.state === "succeeded" || j.state === "failed")).at(-1);
        return learnJob ? afterLearn(snap, learnJob, e.seq) : [];
      });
    }

    case "job.retry_requested": {
      const job = e.jobId ? snap.job(e.jobId) : null;
      const w = job?.workId && !KNOWLEDGE_JOB_TYPES.includes(job.type) ? snap.work(job.workId) : null;
      // A failed job, or one held for an approval you'd rather not wait for.
      if (!job || !(job.state === "failed" || (job.state === "waiting" && w && awaitsApproval(w)))) return [];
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
    works: (id) => db.works.list(id),
    workJobs: (id) => db.jobs.ofWork(id),
    knowledge: (projectId) => db.knowledge.list(projectId).filter((e) => !e.archived),
    decided: (projectId) => db.knowledge.decided(projectId),
    spent: (workId) => db.jobs.ofWork(workId).reduce((sum, j) => sum + db.jobs.runs(j.id).reduce((s, r) => s + (r.costUsd ?? 0), 0), 0),
    projectIds: () => db.projects.list().map((p) => p.id),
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
        const byKey = new Map<string, string>();
        for (const w of a.output.works) {
          const work = db.works.create(a.projectId, {
            title: w.title,
            summary: w.summary,
            rationale: w.rationale,
            cards: w.cards.map((c) => ({ cardId: c.id, part: c.part })),
            createdByRun: a.runId,
            contextSnapshot: text(w.cards.map((c) => c.id)),
          });
          byKey.set(w.key, work.id);
          emit({ kind: "work.created", source: "dispatcher", workId: work.id, runId: a.runId, payload: { number: work.number, title: work.title } });
        }
        // What they build on: another of these works by its key, or an existing one by its number.
        const existing = new Map(db.works.list(a.projectId).map((x) => [x.number, x.id]));
        for (const w of a.output.works) {
          const deps = w.depends_on.flatMap((d) => {
            const wo = d.work.match(/^WO-(\d+)$/i);
            const id = wo ? existing.get(Number(wo[1])) : byKey.get(d.work);
            return id ? [{ workId: id, reason: d.reason }] : [];
          });
          if (deps.length) db.works.setDeps(byKey.get(w.key)!, "grouping", deps);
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
      case "prClosed":
        db.works.setPrClosed(a.workId, a.state);
        break;
      case "cleaned":
        db.works.setCleaned(a.workId);
        break;
      case "deleteWork":
        db.works.delete(a.workId);
        emit({ ...a.event, workId: a.workId });
        break;
      case "stopJob":
        break;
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
