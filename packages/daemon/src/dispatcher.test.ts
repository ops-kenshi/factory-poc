import { expect, test } from "bun:test";
import { type Card, defaultSettings, type FactoryEvent, type Job, type KnowledgeChange, type Settings, type Work } from "@factory/core";
import { cardSetKey, PR_CHECK_MS, PRUNE_CHECK_MS, type PruneScope, rules, type Snapshot } from "./dispatcher.ts";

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

const work = (o: Partial<Work> = {}) => ({ id: "w", projectId: "p", number: 3, status: "active", cards: [], deps: [], stages: [], ...o }) as Work;

function snap(
  o: { settings?: Settings | null; cards?: Card[]; open?: Job[]; job?: Job | null; inWork?: boolean; work?: Work | null; status?: Record<string, string>; tags?: Record<string, string[]>; scopes?: PruneScope[]; decided?: KnowledgeChange[]; spent?: number; jobs?: Job[] } = {},
): Snapshot {
  const s = defaultSettings();
  s.statuses["ready for ai"] = "ready for ai";
  s.clickup.folderId = "F1";
  return {
    settings: () => (o.settings === undefined ? s : o.settings),
    candidates: () => o.cards ?? [card("a", 1), card("b", 2)],
    openJobs: () => o.open ?? [],
    job: (id) => o.jobs?.find((j) => j.id === id) ?? o.job ?? null,
    inLiveWork: () => o.inWork ?? false,
    work: () => o.work ?? null,
    works: () => (o.work ? [o.work] : []),
    workJobs: () => o.jobs ?? o.open ?? [],
    cardStatus: (_p, id) => o.status?.[id] ?? null,
    cardTagged: (_p, id, tag) => (o.tags?.[id] ?? []).includes(tag),
    knowledge: () => [],
    decided: () => o.decided ?? [],
    spent: () => o.spent ?? 0,
    pruneScopes: () => o.scopes ?? [],
    projectIds: () => ["p"],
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

test("a new ClickUp source leaves grouping to the sync it starts; other settings changes group at once", () => {
  expect(rules(event("settings.changed", { payload: { sections: ["clickup", "statuses"] } }), snap())).toEqual([]);
  expect(rules(event("settings.changed", { payload: { sections: ["statuses"] } }), snap()).map((a) => a.kind)).toEqual(["enqueue"]);
  // No source at all: the cards in the db aren't grouped.
  const none = defaultSettings();
  none.statuses["ready for ai"] = "ready for ai";
  expect(rules(event("settings.changed", { payload: { sections: ["statuses"] } }), snap({ settings: none }))).toEqual([]);
  none.clickup.listIds = ["L1"];
  expect(rules(event("settings.changed", { payload: { sections: ["statuses"] } }), snap({ settings: none })).map((a) => a.kind)).toEqual(["enqueue"]);
});

test("automatic grouping off: syncs and settings changes don't group; a regroup you ask for still does", () => {
  const manual = defaultSettings();
  manual.statuses["ready for ai"] = "ready for ai";
  manual.clickup.listIds = ["L1"];
  manual.triage.autoGroup = false;
  expect(rules(event("sync.finished"), snap({ settings: manual }))).toEqual([]);
  expect(rules(event("settings.changed", { payload: { sections: ["triage"] } }), snap({ settings: manual }))).toEqual([]);
  expect(rules(event("work_creation.requested"), snap({ settings: manual })).map((a) => a.kind)).toEqual(["enqueue"]);
});

test("letting a blocked work go on takes it up where it stopped; one that isn't blocked is left alone", () => {
  const blocked = work({ status: "waiting", waitingReason: "Blocked: WO-1 needs WO-2 and WO-3, which are on separate branches" });
  const wt = job({ id: "wt", type: "worktree", workId: "w", state: "succeeded" });
  expect(rules(event("work.unblock_requested", { workId: "w" }), snap({ work: blocked, jobs: [wt] }))).toMatchObject([
    { kind: "workStatus", status: "active" },
    { kind: "enqueue", job: { type: "worktree" } },
  ]);
  expect(rules(event("work.unblock_requested", { workId: "w" }), snap({ work: work({ status: "waiting", waitingReason: "Testing failed" }) }))).toEqual([]);
});

test("stopping takes the running stage only; its failure then waits for you, without learning or a retry", () => {
  const active = work({ status: "active", worktreePath: "/tree" });
  const running = job({ id: "d", type: "development", workId: "w", state: "leased" });
  expect(rules(event("work.stop_requested", { workId: "w" }), snap({ work: active, jobs: [running] }))).toMatchObject([
    { kind: "stopJob", jobId: "d" },
    { kind: "workStatus", status: "waiting", reason: "Stopped: you stopped Development" },
  ]);
  // A shell step or nothing running: nothing to stop.
  expect(rules(event("work.stop_requested", { workId: "w" }), snap({ work: active, jobs: [job({ type: "delivery", workId: "w", state: "leased" })] }))).toEqual([]);
  const stopped = work({ status: "waiting", waitingReason: "Stopped: you stopped Development", worktreePath: "/tree" });
  const acts = rules(event("run.failed", { jobId: "d", payload: { error: "lost", lost: true } }), snap({ job: running, work: stopped }));
  expect(acts).toMatchObject([
    { kind: "jobState", state: "failed", lastError: "You stopped it" },
    { kind: "stage", name: "development", state: "failed" },
  ]);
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
  // After Planning, the branch moves onto what the plan's dependencies call for, then Development.
  expect(next("planning").map((a) => (a.kind === "enqueue" ? a.job.type : a.kind))).toEqual(["jobState", "stage", "base"]);
  expect(next("base").map((a) => (a.kind === "enqueue" ? a.job.type : a.kind))).toEqual(["jobState", "development"]);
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

test("a stage out of attempts, in a work that never got a worktree, fails, and the work waits with the reason", () => {
  const acts = rules(
    event("run.failed", { jobId: "j", payload: { error: "The test command failed (exit 1):\nboom" } }),
    snap({ job: job({ type: "testing", workId: "w", attempts: 2, maxAttempts: 2 }), work: work() }),
  );
  expect(acts.map((a) => a.kind)).toEqual(["jobState", "stage", "workStatus"]);
  expect(acts[2]).toMatchObject({ status: "waiting", reason: "Testing failed: The test command failed (exit 1):" });
});

const fails = (o: { attempts: number; payload?: Record<string, unknown> }, s: Parameters<typeof snap>[0] = {}) =>
  rules(
    event("run.failed", { jobId: "j", payload: { error: "venv missing", ...o.payload } }),
    snap({ job: job({ type: "testing", workId: "w", attempts: o.attempts, maxAttempts: 2 }), work: work({ worktreePath: "/tree", budget: { usd: 6, cards: 1 } }), ...s }),
    1_000,
  );

test("a stage with a try left is learned from first; the retry waits for it, without a timer", () => {
  const acts = fails({ attempts: 1 });
  expect(acts).toMatchObject([
    { kind: "jobState", state: "waiting", lastError: "venv missing" },
    { kind: "enqueue", job: { type: "learn", workId: "w", dedupeKey: "learn:w:retry:j:1", payload: { outcome: "failed", step: "testing", then: { retry: "j" } } } },
  ]);
  // Learning off: the timer, as before.
  const off = defaultSettings();
  off.knowledge.learn = false;
  expect(fails({ attempts: 1 }, { settings: off }).map((a) => a.kind)).toEqual(["jobState", "timer"]);
});

test("out of tries, a stage is learned from, then planned again once and while the budget lasts; then the work waits", () => {
  expect(fails({ attempts: 2 })).toMatchObject([
    { kind: "jobState", state: "failed" },
    { kind: "stage", name: "testing", state: "failed" },
    { kind: "enqueue", job: { type: "learn", payload: { then: { replan: "j" } } } },
  ]);
  const replanned = job({ id: "p1", type: "planning", workId: "w", state: "succeeded", payload: { auto: true } });
  expect(fails({ attempts: 2 }, { jobs: [replanned, job({ type: "testing", workId: "w", attempts: 2 })] }).at(-1)).toMatchObject({ kind: "workStatus", status: "waiting" });
  expect(fails({ attempts: 2 }, { spent: 6 }).at(-1)).toMatchObject({ kind: "workStatus", status: "waiting" });
});

test("a refused command isn't retried: it's learned from, then planned again without it; refused again, the work waits for you", () => {
  const acts = fails({ attempts: 1, payload: { refused: ["npm install"] } });
  expect(acts).toMatchObject([
    { kind: "jobState", state: "failed", lastError: expect.stringContaining("These commands were refused: `npm install`.") },
    { kind: "stage", name: "testing", state: "failed" },
    { kind: "enqueue", job: { type: "learn", payload: { then: { replan: "j" } } } },
  ]);
  // Learning off: planned again at once, told which commands.
  const off = defaultSettings();
  off.knowledge.learn = false;
  const planned = fails({ attempts: 1, payload: { refused: ["npm install"] } }, { settings: off });
  expect(planned.find((a) => a.kind === "enqueue")).toMatchObject({ job: { type: "planning", payload: { why: expect.stringContaining("Plan so no step needs them") } } });
  // The plan made after that was refused too: only you can allow the command.
  const replanned = job({ id: "p1", type: "planning", workId: "w", state: "succeeded", payload: { auto: true } });
  const waits = fails({ attempts: 1, payload: { refused: ["npm install"] } }, { jobs: [replanned, job({ type: "testing", workId: "w", attempts: 1 })] });
  expect(waits.at(-1)).toMatchObject({ kind: "workStatus", status: "waiting", reason: "Testing failed: venv missing" });
});

test("after learning, the held retry is queued; a proposal for the work holds it until you decide", () => {
  const held = job({ id: "t", type: "testing", workId: "w", state: "waiting" });
  const learn = job({ id: "l", type: "learn", workId: "w", payload: { outcome: "failed", then: { retry: "t" } } });
  const done = (s: Parameters<typeof snap>[0]) => rules(event("run.succeeded", { jobId: "l" }), snap({ job: learn, jobs: [held, learn], work: work(), ...s }));
  expect(done({})).toMatchObject([{ kind: "jobState", jobId: "l", state: "succeeded" }, { kind: "jobState", jobId: "t", state: "queued" }]);

  const proposal = { id: "c1", state: "proposed", workId: "w", after: { title: "worktree.setup" } } as KnowledgeChange;
  const waits = done({ decided: [proposal] });
  expect(waits[1]).toMatchObject({ kind: "workStatus", status: "waiting", reason: "Approval: a change learn proposed (worktree.setup) waits for you; it carries on once decided" });

  // Decided: the work is active again and its retry queued. Still proposed: it keeps waiting.
  const waiting = work({ status: "waiting", waitingReason: waits[1]!.kind === "workStatus" ? waits[1]!.reason! : "" });
  const decided = (d: KnowledgeChange[]) => rules(event("knowledge.changed"), snap({ jobs: [held, { ...learn, state: "succeeded" }], work: waiting, decided: d }));
  expect(decided([])).toMatchObject([{ kind: "workStatus", status: "active" }, { kind: "jobState", jobId: "t", state: "queued" }]);
  expect(decided([proposal])).toEqual([]);
  // Retrying by hand doesn't wait for the decision.
  expect(rules(event("job.retry_requested", { jobId: "t" }), snap({ job: held, work: waiting })).map((a) => a.kind)).toEqual(["jobState", "workStatus"]);
});

test("after learning from the last try, the work is planned again, told why", () => {
  const failed = job({ id: "t", type: "testing", workId: "w", state: "failed", lastError: "venv missing" });
  const learn = job({ id: "l", type: "learn", workId: "w", payload: { outcome: "failed", then: { replan: "t" } } });
  const acts = rules(event("run.succeeded", { jobId: "l" }), snap({ job: learn, jobs: [failed, learn], work: work({ worktreePath: "/tree" }) }));
  expect(acts.at(-1)).toMatchObject({ kind: "enqueue", job: { type: "planning", payload: { why: "venv missing", auto: true } } });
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

// Cleaning up (docs/WORK_ORDERS.md "Cleaning up").
const delivered = (o: Partial<Work> = {}) =>
  work({ status: "delivered", prUrl: "https://github.com/o/r/pull/1", branch: "factory/wo-3-x", worktreePath: "/r/.worktrees/x", prClosedAt: null, cleanedAt: null, ...o });
const cleanups = (actions: ReturnType<typeof rules>) => actions.filter((a) => a.kind === "enqueue" && a.job.type === "cleanup");

test("the PR timer comes back every 10 minutes and queues a pr-check for a project with a PR in review", () => {
  const now = 1_000;
  expect(rules(event("timer.fired", { payload: { kind: "pr-check" } }), snap({ work: delivered() }), now)).toEqual([
    expect.objectContaining({ kind: "timer", key: "pr-check", fireAt: now + PR_CHECK_MS }),
    expect.objectContaining({ kind: "enqueue", job: expect.objectContaining({ projectId: "p", type: "pr-check" }) }),
  ]);
});

test("no pr-check while one is open, or when no PR is in review", () => {
  const fired = event("timer.fired", { payload: { kind: "pr-check" } });
  const only = (a: ReturnType<typeof rules>) => a.map((x) => x.kind);
  expect(only(rules(fired, snap({ work: delivered(), open: [job({ type: "pr-check", state: "queued" })] })))).toEqual(["timer"]);
  expect(only(rules(fired, snap({ work: delivered({ prClosedAt: 5 }) })))).toEqual(["timer"]);
  expect(only(rules(fired, snap({ work: delivered({ prUrl: null }) })))).toEqual(["timer"]);
  expect(only(rules(fired, snap({ work: work({ status: "active", prUrl: "u" }) })))).toEqual(["timer"]);
});

test("the daemon starting sets the PR timer", () => {
  expect(rules(event("daemon.started"), snap(), 9)).toContainEqual(expect.objectContaining({ kind: "timer", key: "pr-check", fireAt: 9 }));
});

test("a merged PR is recorded and the work cleaned up", () => {
  const actions = rules(event("work.pr_closed", { workId: "w", payload: { state: "MERGED" } }), snap({ work: delivered() }));
  expect(actions[0]).toEqual({ kind: "prClosed", workId: "w", state: "MERGED" });
  expect(cleanups(actions)).toEqual([expect.objectContaining({ job: expect.objectContaining({ type: "cleanup", workId: "w", dedupeKey: "cleanup:w" }) })]);
});

test("a closed PR is cleaned up too, but only once", () => {
  expect(rules(event("work.pr_closed", { workId: "w", payload: { state: "CLOSED" } }), snap({ work: delivered() }))[0]).toEqual({ kind: "prClosed", workId: "w", state: "CLOSED" });
  expect(rules(event("work.pr_closed", { workId: "w", payload: { state: "MERGED" } }), snap({ work: delivered({ prClosedAt: 1 }) }))).toEqual([]);
});

test("cleanup waits for a learn run of the work, and comes when it ends", () => {
  const learning = job({ id: "L", type: "learn", workId: "w", state: "leased" });
  expect(cleanups(rules(event("work.pr_closed", { workId: "w", payload: { state: "MERGED" } }), snap({ work: delivered(), jobs: [learning] })))).toEqual([]);
  const after = rules(event("run.succeeded", { jobId: "L", workId: "w" }), snap({ work: delivered({ prClosedAt: 1 }), jobs: [learning] }));
  expect(cleanups(after)).toHaveLength(1);
  const failed = rules(event("run.failed", { jobId: "L", workId: "w", payload: { error: "x" } }), snap({ work: delivered({ prClosedAt: 1 }), jobs: [{ ...learning, attempts: 2 }] }));
  expect(cleanups(failed)).toHaveLength(1);
});

test("a learn run ending doesn't clean up a work whose PR is still open", () => {
  const learning = job({ id: "L", type: "learn", workId: "w", state: "leased" });
  expect(cleanups(rules(event("run.succeeded", { jobId: "L", workId: "w" }), snap({ work: delivered(), jobs: [learning] })))).toEqual([]);
});

test("a cancelled work is cleaned up; one cleaned already, or never checked out, isn't", () => {
  const cancelled = event("work.cancelled", { workId: "w" });
  expect(cleanups(rules(cancelled, snap({ work: delivered({ status: "cancelled", prUrl: null }) })))).toHaveLength(1);
  expect(rules(cancelled, snap({ work: delivered({ status: "cancelled", cleanedAt: 2 }) }))).toEqual([]);
  expect(rules(cancelled, snap({ work: work({ status: "cancelled", branch: null, worktreePath: null }) }))).toEqual([]);
});

test("work.cleaned_up marks the work cleaned", () => {
  expect(rules(event("work.cleaned_up", { workId: "w" }), snap({ work: delivered() }))).toEqual([{ kind: "cleaned", workId: "w" }]);
});
