import { expect, test } from "bun:test";
import { type Card, defaultSettings, type FactoryEvent, type Job, type Settings, type Work } from "@factory/core";
import { cardSetKey, PRUNE_CHECK_MS, type PruneScope, rules, type Snapshot } from "./dispatcher.ts";

const event = (kind: string, more: Partial<FactoryEvent> = {}): FactoryEvent => ({
  seq: 7,
  id: "e",
  projectId: "p",
  kind,
  source: "test",
  workId: null,
  jobId: null,
  runId: null,
  cardId: null,
  externalId: null,
  payload: {},
  at: 0,
  ...more,
});
const card = (id: string, dateUpdated: number) => ({ id, dateUpdated }) as Card;
const job = (o: Partial<Job>): Job => ({
  id: "j",
  projectId: "p",
  type: "work-creation",
  workId: null,
  state: "leased",
  attempts: 1,
  maxAttempts: 2,
  notBefore: 0,
  dedupeKey: "k",
  payload: {},
  createdByEvent: null,
  lastError: null,
  createdAt: 0,
  updatedAt: 0,
  ...o,
});

const work = (o: Partial<Work> = {}) => ({ id: "w", projectId: "p", number: 3, status: "active", cards: [], stages: [], ...o }) as Work;

function snap(
  o: { settings?: Settings | null; cards?: Card[]; open?: Job[]; job?: Job | null; inWork?: boolean; work?: Work | null; status?: Record<string, string>; tags?: Record<string, string[]>; scopes?: PruneScope[] } = {},
): Snapshot {
  const s = defaultSettings();
  s.statuses["ready for ai"] = "ready for ai";
  return {
    settings: () => (o.settings === undefined ? s : o.settings),
    candidates: () => o.cards ?? [card("a", 1), card("b", 2)],
    openJobs: () => o.open ?? [],
    job: () => o.job ?? null,
    inLiveWork: () => o.inWork ?? false,
    work: () => o.work ?? null,
    workJobs: () => o.open ?? [],
    cardStatus: (_p, id) => o.status?.[id] ?? null,
    cardTagged: (_p, id, tag) => (o.tags?.[id] ?? []).includes(tag),
    knowledge: () => [],
    decided: () => [],
    pruneScopes: () => o.scopes ?? [],
  };
}

test("a new work with cards from triage moves them to ready for ai; one without stays as it is", () => {
  const s = defaultSettings();
  s.statuses["ready for ai"] = "ready for ai";
  s.triage.statuses = ["to do", "Backlog"];
  const w = work({ status: "pending", cards: [{ cardId: "a", part: null }, { cardId: "b", part: null }] as Work["cards"] });
  const created = event("work.created", { workId: "w" });
  const [a] = rules(created, snap({ settings: s, work: w, status: { a: "ready for ai", b: "backlog" } }));
  expect(a).toMatchObject({ kind: "enqueue", job: { type: "tracker.move", workId: "w", payload: { to: "ready for ai" }, dedupeKey: "tracker.move:w:ready for ai" } });
  expect(rules(created, snap({ settings: s, work: w, status: { a: "ready for ai", b: "ready for ai" } }))).toEqual([]);
});

test("a finished sync queues work creation for the candidates, keyed by the cards as they are", () => {
  const [a] = rules(event("sync.finished"), snap());
  expect(a).toMatchObject({ kind: "enqueue", job: { type: "work-creation", maxAttempts: 2, payload: { cards: [{ id: "a", dateUpdated: 1 }, { id: "b", dateUpdated: 2 }] } } });
  if (a?.kind === "enqueue") expect(a.job.dedupeKey).toBe(`work-creation:p:${cardSetKey([{ id: "b", dateUpdated: 2 }, { id: "a", dateUpdated: 1 }])}`);
  // A requested regroup gets its own key.
  const [r] = rules(event("work_creation.requested"), snap());
  if (r?.kind === "enqueue") expect(r.job.dedupeKey.endsWith(":req7")).toBe(true);
});

test("no work creation without a ready status, without candidates, or while one is open", () => {
  const none = defaultSettings();
  expect(rules(event("sync.finished"), snap({ settings: none }))).toEqual([]);
  expect(rules(event("sync.finished"), snap({ cards: [] }))).toEqual([]);
  expect(rules(event("sync.finished"), snap({ open: [job({ state: "queued" })] }))).toEqual([]);
});

test("a failed run retries after a wait while under budget, then fails the job", () => {
  const [state, timer] = rules(event("run.failed", { jobId: "j", payload: { error: "bad" } }), snap({ job: job({ attempts: 1 }) }), 1_000);
  expect(state).toMatchObject({ kind: "jobState", state: "waiting", lastError: "bad" });
  expect(timer).toEqual({ kind: "timer", key: "retry:j", fireAt: 31_000, payload: { kind: "retry", jobId: "j" } });
  expect(rules(event("run.failed", { jobId: "j", payload: { error: "bad" } }), snap({ job: job({ attempts: 2 }) }))).toEqual([
    { kind: "jobState", jobId: "j", state: "failed", lastError: "bad", event: { kind: "job.failed", source: "dispatcher", payload: { error: "bad" } } },
  ]);
});

test("timers requeue waiting jobs; run outcomes only touch leased jobs", () => {
  expect(rules(event("timer.fired", { payload: { kind: "retry", jobId: "j" } }), snap({ job: job({ state: "waiting" }) }), 5)).toEqual([
    { kind: "jobState", jobId: "j", state: "queued", notBefore: 5 },
  ]);
  expect(rules(event("run.succeeded", { jobId: "j" }), snap({ job: job({ state: "succeeded" }) }))).toEqual([]);
  expect(rules(event("run.succeeded", { jobId: "j" }), snap({ job: job({}) }))[0]).toMatchObject({ state: "succeeded" });
});

test("a proposal is checked again before works are written", () => {
  const cards = [{ id: "a", dateUpdated: 1 }];
  const output = { version: 1, works: [{ key: "w", title: "T", summary: "S", rationale: "", cards: [{ id: "a", part: null }] }], ignored: [], needs_human: [] };
  expect(rules(event("work_creation.proposed", { payload: { output, cards } }), snap())[0]).toMatchObject({ kind: "createWorks" });
  expect(rules(event("work_creation.proposed", { payload: { output: { ...output, works: [] }, cards } }), snap())).toEqual([]);
});

test("a change to a card in a live work marks the work", () => {
  expect(rules(event("card.upserted", { cardId: "a" }), snap({ inWork: true }))).toEqual([{ kind: "markCardChanged", projectId: "p", cardId: "a" }]);
  expect(rules(event("card.upserted", { cardId: "a" }), snap())).toEqual([]);
});

test("go makes a snapshot, then the work active: stages, cards to ai working, then the worktree", () => {
  const acts = rules(event("work.go_requested", { workId: "w" }), snap({ work: work({ status: "pending" }) }));
  expect(acts.map((a) => a.kind)).toEqual(["snapshot", "createStages", "workStatus", "enqueue", "enqueue"]);
  expect(acts[0]).toEqual({ kind: "snapshot", projectId: "p", name: "before go WO-3", workId: "w" });
  expect(acts[2]).toMatchObject({ status: "active" });
  expect(acts[3]).toMatchObject({ job: { type: "tracker.move", payload: { to: "ai working" }, maxAttempts: 3 } });
  expect(acts[4]).toMatchObject({ job: { type: "worktree", workId: "w", dedupeKey: "worktree:w:r1" } });
  // Only from pending.
  expect(rules(event("work.go_requested", { workId: "w" }), snap({ work: work({ status: "active" }) }))).toEqual([]);
});

test("each finished step queues the next, and delivery makes the work delivered", () => {
  const w = work({});
  const next = (type: string) => rules(event("run.succeeded", { jobId: "j" }), snap({ job: job({ type, workId: "w" }), work: w }));
  expect(next("worktree").map((a) => (a.kind === "enqueue" ? a.job.type : a.kind))).toEqual(["jobState", "planning"]);
  expect(next("planning").map((a) => (a.kind === "enqueue" ? a.job.type : a.kind))).toEqual(["jobState", "stage", "development"]);
  expect(next("development").find((a) => a.kind === "enqueue")).toMatchObject({ job: { type: "testing", maxAttempts: 2 } });
  // Delivery runs in the daemon: three attempts, like the other shell jobs.
  expect(next("testing").find((a) => a.kind === "enqueue")).toMatchObject({ job: { type: "delivery", maxAttempts: 3 } });
  expect(next("delivery").slice(1)).toEqual([
    { kind: "stage", workId: "w", name: "delivery", state: "passed" },
    { kind: "workStatus", workId: "w", status: "delivered", event: { kind: "work.delivered", source: "dispatcher" } },
  ]);
  // Moving the cards leads nowhere by itself.
  expect(next("tracker.move").map((a) => a.kind)).toEqual(["jobState"]);
  // A cancelled work goes no further.
  expect(rules(event("run.succeeded", { jobId: "j" }), snap({ job: job({ type: "planning", workId: "w" }), work: work({ status: "cancelled" }) })).map((a) => a.kind)).toEqual(["jobState"]);
});

test("a stage's start marks it running", () => {
  expect(rules(event("run.started", { jobId: "j" }), snap({ job: job({ type: "development", workId: "w" }), work: work() }))).toEqual([
    { kind: "stage", workId: "w", name: "development", state: "running" },
  ]);
  expect(rules(event("run.started", { jobId: "j" }), snap({ job: job({ type: "worktree", workId: "w" }) }))).toEqual([]);
});

test("a stage out of attempts fails, and the work waits with the reason", () => {
  const acts = rules(
    event("run.failed", { jobId: "j", payload: { error: "The test command failed (exit 1):\nboom" } }),
    snap({ job: job({ type: "testing", workId: "w", attempts: 2, maxAttempts: 2 }), work: work() }),
  );
  expect(acts.map((a) => a.kind)).toEqual(["jobState", "stage", "workStatus"]);
  expect(acts[2]).toMatchObject({ status: "waiting", reason: "Testing failed: The test command failed (exit 1):" });
});

test("retry resumes a waiting work; cancel stops it, and a cancelled work isn't retried", () => {
  const failed = job({ state: "failed", type: "testing", workId: "w" });
  const retry = rules(event("job.retry_requested", { jobId: "j" }), snap({ job: failed, work: work({ status: "waiting" }) }));
  expect(retry.map((a) => a.kind)).toEqual(["jobState", "workStatus"]);
  expect(retry[1]).toMatchObject({ status: "active" });
  expect(rules(event("job.retry_requested", { jobId: "j" }), snap({ job: failed, work: work({ status: "cancelled" }) }))).toEqual([]);
  expect(rules(event("work.cancel_requested", { workId: "w" }), snap({ work: work() })).map((a) => a.kind)).toEqual(["cancelWork", "workStatus"]);
  expect(rules(event("work.cancel_requested", { workId: "w" }), snap({ work: work({ status: "delivered" }) }))).toEqual([]);
});

test("a card change marks its live work, but a status move alone doesn't", () => {
  const e = (change: string) => event("card.upserted", { cardId: "c", payload: { change } });
  expect(rules(e("updated"), snap({ inWork: true }))).toEqual([{ kind: "markCardChanged", projectId: "p", cardId: "c" }]);
  expect(rules(e("status"), snap({ inWork: true }))).toEqual([]);
});

test("cards grouping couldn't take for lack of information get the needs-info job; none when the tag is empty", () => {
  const cards = [{ id: "a", dateUpdated: 1 }, { id: "b", dateUpdated: 2 }];
  const output = {
    version: 1,
    works: [{ key: "w", title: "T", summary: "S", rationale: "", cards: [{ id: "a", part: null }] }],
    ignored: [],
    needs_human: [{ card_ids: ["b"], question: "Which page?" }],
  };
  const proposed = event("work_creation.proposed", { payload: { output, cards } });
  const acts = rules(proposed, snap());
  expect(acts.map((a) => a.kind)).toEqual(["createWorks", "enqueue"]);
  expect(acts[1]).toMatchObject({ job: { type: "tracker.needs-info", payload: { tag: "needs more info", cards: [{ id: "b", question: "Which page?" }] } } });
  const s = defaultSettings();
  s.triage.needsInfoTag = " ";
  expect(rules(proposed, snap({ settings: s })).map((a) => a.kind)).toEqual(["createWorks"]);
});

test("a new work whose card has the needs-info tag queues taking it off", () => {
  const s = defaultSettings();
  s.statuses["ready for ai"] = "ready for ai";
  const w = work({ status: "pending", cards: [{ cardId: "a", part: null }] as Work["cards"] });
  const created = event("work.created", { workId: "w" });
  expect(rules(created, snap({ settings: s, work: w, status: { a: "ready for ai" }, tags: { a: ["needs more info"] } }))).toEqual([
    expect.objectContaining({ kind: "enqueue", job: expect.objectContaining({ type: "tracker.untag", workId: "w", payload: { tag: "needs more info" } }) }),
  ]);
  expect(rules(created, snap({ settings: s, work: w, status: { a: "ready for ai" } }))).toEqual([]);
});

test("a delivered or stuck work is learned from, once for each, unless the project turned it off", () => {
  const learned = (kind: string, settings?: Settings) => rules(event(kind, { workId: "w" }), snap({ work: work(), settings }));
  expect(learned("work.delivered")).toEqual([{ kind: "enqueue", job: expect.objectContaining({ type: "learn", workId: "w", dedupeKey: "learn:w:delivered" }) }]);
  expect(learned("work.waiting")).toEqual([{ kind: "enqueue", job: expect.objectContaining({ dedupeKey: "learn:w:stuck" }) }]);
  const off = defaultSettings();
  off.knowledge.learn = false;
  expect(learned("work.delivered", off)).toEqual([]);
});

test("a learn job that fails or is retried leaves its work as it is", () => {
  const failed = rules(event("run.failed", { jobId: "j" }), snap({ job: job({ type: "learn", workId: "w", attempts: 2 }), work: work() }));
  expect(failed.map((a) => a.kind)).toEqual(["jobState"]);
  const retried = rules(event("job.retry_requested", { jobId: "j" }), snap({ job: job({ type: "learn", workId: "w", state: "failed" }), work: work({ status: "waiting" }) }));
  expect(retried.map((a) => a.kind)).toEqual(["jobState"]);
});

test("the daily check prunes only the scopes that are due, and sets the next check", () => {
  const day = 86_400_000;
  const now = 100 * day;
  const scope = (o: Partial<PruneScope>): PruneScope => ({ scope: "p", projectId: "p", unpinned: 10, since: now - 30 * day, running: false, ...o });
  const pruned = (o: Partial<PruneScope>, settings?: Settings) =>
    rules(event("timer.fired", { payload: { kind: "prune-check" } }), snap({ scopes: [scope(o)], settings }), now).flatMap((a) => (a.kind === "enqueue" ? [a.job.payload!.scope] : []));
  expect(pruned({})).toEqual(["p"]);
  expect(pruned({ scope: "global" })).toEqual(["global"]);
  expect(pruned({ since: now - 29 * day })).toEqual([]);
  expect(pruned({ unpinned: 9 })).toEqual([]);
  expect(pruned({ running: true })).toEqual([]);
  const off = defaultSettings();
  off.knowledge.prune = false;
  expect(pruned({}, off)).toEqual([]);
  expect(rules(event("timer.fired", { payload: { kind: "prune-check" } }), snap(), now)).toEqual([expect.objectContaining({ kind: "timer", fireAt: now + PRUNE_CHECK_MS })]);
});
