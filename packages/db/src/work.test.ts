import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Db, openDb } from "./db.ts";

let db: Db;
let pid: string;
const task = (id: string, status: string, updated: number) => ({ id, name: `Card ${id}`, url: `https://x/${id}`, list: { id: "L1" }, status: { status }, date_updated: String(updated) });
const opts = { leaseMs: 60_000, dir: (id: string) => `/runs/${id}` };

beforeEach(() => {
  db = openDb(":memory:");
  pid = db.projects.create({ name: "atlas", repoPath: "/repo" }).id;
});
afterEach(() => db.close());

test("candidates leave out cards in a live work and cards triaged as they are", () => {
  for (const [id, t] of [["a", 1], ["b", 2], ["c", 3]] as const) db.cards.upsert(pid, task(id, "Ready for AI", t));
  db.cards.upsert(pid, task("d", "to do", 4));
  db.works.create(pid, { title: "W", summary: "s", rationale: "", cards: [{ cardId: "a", part: null }], contextSnapshot: "" });
  db.cards.setTriage(pid, "b", "needs_human", "Which page?", 2);
  expect(db.cards.candidates(pid, ["ready for ai"]).map((c) => c.id)).toEqual(["c"]);
  expect(db.cards.candidates(pid, ["ready for ai"], { includeTriaged: true }).map((c) => c.id)).toEqual(["b", "c"]);
  expect(db.cards.get(pid, "b")).toMatchObject({ triage: "needs_human", triageNote: "Which page?", workNumber: null });
  expect(db.cards.get(pid, "a")!.workNumber).toBe(1);
  // A change to the card ends its triage.
  db.cards.upsert(pid, task("b", "ready for ai", 5));
  expect(db.cards.get(pid, "b")!.triage).toBeNull();
  expect(db.cards.candidates(pid, ["ready for ai"]).map((c) => c.id)).toEqual(["c", "b"]);
  // Several statuses: triage ones too.
  expect(db.cards.candidates(pid, ["To Do", "ready for ai"]).map((c) => c.id)).toEqual(["c", "d", "b"]);
  expect(db.cards.candidates(pid, [])).toEqual([]);
});

test("works are numbered per project and keep their cards", () => {
  const w1 = db.works.create(pid, { title: "One", summary: "s", rationale: "r", cards: [{ cardId: "a", part: null }], contextSnapshot: "a" });
  const w2 = db.works.create(pid, { title: "Two", summary: "s", rationale: "r", cards: [{ cardId: "b", part: "UI" }, { cardId: "c", part: null }], contextSnapshot: "" });
  expect([w1.number, w2.number]).toEqual([1, 2]);
  expect(w2.cards).toEqual([{ cardId: "b", part: "UI" }, { cardId: "c", part: null }]);
  expect(db.works.list(pid).map((w) => w.title)).toEqual(["Two", "One"]);
  expect(db.works.markCardChanged(pid, "a")).toBe(1);
  expect(db.works.get(w1.id)!.cardChanged).toBe(true);
});

test("jobs dedupe, claim into free slots, and release their lease when the run ends", () => {
  const a = db.jobs.enqueue({ projectId: pid, type: "work-creation", maxAttempts: 2, dedupeKey: "k1" })!;
  expect(db.jobs.enqueue({ projectId: pid, type: "work-creation", maxAttempts: 2, dedupeKey: "k1" })).toBeNull();
  db.jobs.enqueue({ projectId: pid, type: "work-creation", maxAttempts: 2, dedupeKey: "k2" });

  const first = db.jobs.claim("me", { agent: 1, shell: 2 }, opts)!;
  expect(first.job).toMatchObject({ id: a.id, state: "leased", attempts: 1 });
  expect(first.run).toMatchObject({ attempt: 1, outcome: "running", dir: `/runs/${first.run.id}` });
  // The one AI slot is taken.
  expect(db.jobs.claim("me", { agent: 1, shell: 2 }, opts)).toBeNull();
  expect(db.jobs.lease(a.id)!.holder).toBe("me");

  db.jobs.finishRun(first.run.id, { outcome: "succeeded", exitCode: 0, costUsd: 0.01, tokens: { output: 5 } });
  expect(db.jobs.lease(a.id)).toBeNull();
  expect(db.jobs.getRun(first.run.id)).toMatchObject({ outcome: "succeeded", costUsd: 0.01, tokens: { output: 5 } });
  db.jobs.setState(a.id, "succeeded");
  const second = db.jobs.claim("me", { agent: 1, shell: 2 }, opts)!;
  expect(second.job.dedupeKey).toBe("k2");
  // A copied conversation's id is only known from the run's result; a result without one keeps the id it started with.
  db.jobs.runStarted(second.run.id, { sessionId: null, continues: { runId: first.run.id, copy: true } });
  expect(db.jobs.getRun(second.run.id)!.continues).toEqual({ runId: first.run.id, copy: true });
  expect(db.jobs.getRun(first.run.id)!.continues).toBeNull();
  db.jobs.finishRun(second.run.id, { outcome: "succeeded", sessionId: "copy" });
  expect(db.jobs.getRun(second.run.id)!.sessionId).toBe("copy");
  db.jobs.enqueue({ projectId: pid, type: "work-creation", maxAttempts: 2, dedupeKey: "k3" });
  const third = db.jobs.claim("me", { agent: 2, shell: 2 }, opts)!;
  db.jobs.runStarted(third.run.id, { sessionId: "started" });
  db.jobs.finishRun(third.run.id, { outcome: "failed" });
  expect(db.jobs.getRun(third.run.id)!.sessionId).toBe("started");
});

test("a job not yet due waits, and expired leases are listed", () => {
  const j = db.jobs.enqueue({ projectId: pid, type: "work-creation", maxAttempts: 2, dedupeKey: "k" })!;
  db.jobs.setState(j.id, "queued", { notBefore: Date.now() + 60_000 });
  expect(db.jobs.claim("me", { agent: 1, shell: 1 }, opts)).toBeNull();
  db.jobs.setState(j.id, "queued", { notBefore: 0 });
  const c = db.jobs.claim("me", { agent: 1, shell: 1 }, { ...opts, now: 1000, leaseMs: 10 })!;
  expect(db.jobs.expiredLeases(2000).map((l) => l.runId)).toEqual([c.run.id]);
  db.jobs.heartbeat(c.run.id, 60_000, 2000);
  expect(db.jobs.expiredLeases(2000)).toEqual([]);
});

test("timers replace by key and come due in order", () => {
  db.timers.set({ kind: "retry", key: "retry:1", fireAt: 500, payload: { jobId: "1" } });
  db.timers.set({ kind: "retry", key: "retry:1", fireAt: 300, payload: { jobId: "1" } });
  db.timers.set({ kind: "retry", key: "retry:2", fireAt: 900, payload: {} });
  expect(db.timers.due(400).map((t) => [t.key, t.fireAt])).toEqual([["retry:1", 300]]);
  db.timers.remove(db.timers.due(400)[0]!.id);
  expect(db.timers.due(1000).map((t) => t.key)).toEqual(["retry:2"]);
});

test("factory's own updates to a card keep its triage and aren't a change; someone else's after them are", () => {
  db.cards.upsert(pid, task("b", "to do", 2));
  db.cards.setTriage(pid, "b", "needs_human", "Which page?", 2);
  // Factory tags and comments: ClickUp's date_updated moves to 5, and factory records it.
  db.cards.touched(pid, "b", 5);
  expect(db.cards.upsert(pid, { ...task("b", "to do", 5), tags: [{ name: "needs more info" }] } as ReturnType<typeof task>)).toBe("status");
  expect(db.cards.get(pid, "b")!.triage).toBe("needs_human");
  expect(db.cards.candidates(pid, ["to do"])).toEqual([]);
  // Someone answers on the card.
  expect(db.cards.upsert(pid, task("b", "to do", 9))).toBe("updated");
  expect(db.cards.get(pid, "b")!.triage).toBeNull();
  expect(db.cards.candidates(pid, ["to do"]).map((c) => c.id)).toEqual(["b"]);
});

test("a card carries its ClickUp tags' names", () => {
  db.cards.upsert(pid, { ...task("t", "to do", 1), tags: [{ name: "frontend" }, { name: "needs more info" }] } as ReturnType<typeof task>);
  db.cards.upsert(pid, task("u", "to do", 1));
  expect(db.cards.get(pid, "t")!.tags).toEqual(["frontend", "needs more info"]);
  expect(db.cards.get(pid, "u")!.tags).toEqual([]);
});

test("a card's budget is read from its description or a Budget field, and a work adds up its cards' as they are now", () => {
  db.cards.upsert(pid, { ...task("m1", "ready for ai", 1), text_content: "MER-001 · agents: 1 · budget: 3 USD · deliver: PR" } as ReturnType<typeof task>);
  db.cards.upsert(pid, { ...task("m2", "ready for ai", 1), custom_fields: [{ name: "Budget", type: "currency", value: "4.5" }] } as ReturnType<typeof task>);
  db.cards.upsert(pid, task("m3", "ready for ai", 1));
  expect(["m1", "m2", "m3"].map((id) => db.cards.get(pid, id)!.budgetUsd)).toEqual([3, 4.5, null]);
  const w = db.works.create(pid, { title: "W", summary: "s", rationale: "", cards: ["m1", "m2", "m3"].map((cardId) => ({ cardId, part: null })), contextSnapshot: "" });
  expect(w.budget).toEqual({ usd: 7.5, cards: 2 });
  // The card changes: the work's budget follows at once.
  db.cards.upsert(pid, { ...task("m1", "ready for ai", 2), text_content: "MER-001 · budget: 5 USD" } as ReturnType<typeof task>);
  expect(db.works.get(w.id)!.budget).toEqual({ usd: 9.5, cards: 2 });
  const none = db.works.create(pid, { title: "N", summary: "s", rationale: "", cards: [{ cardId: "m3", part: null }], contextSnapshot: "" });
  expect(none.budget).toEqual({ usd: null, cards: 0 });
});
