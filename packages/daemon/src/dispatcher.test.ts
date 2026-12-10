import { expect, test } from "bun:test";
import { type Card, defaultSettings, type FactoryEvent, type Job, type Settings } from "@factory/core";
import { cardSetKey, rules, type Snapshot } from "./dispatcher.ts";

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

function snap(o: { settings?: Settings | null; cards?: Card[]; open?: Job[]; job?: Job | null; inWork?: boolean } = {}): Snapshot {
  const s = defaultSettings();
  s.statuses["ready for ai"] = "ready for ai";
  return {
    settings: () => (o.settings === undefined ? s : o.settings),
    candidates: () => o.cards ?? [card("a", 1), card("b", 2)],
    openJobs: () => o.open ?? [],
    job: () => o.job ?? null,
    inLiveWork: () => o.inWork ?? false,
  };
}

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
