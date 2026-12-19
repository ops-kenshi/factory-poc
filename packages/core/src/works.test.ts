import { expect, test } from "bun:test";
import { blockersOf, validateWorkCreation, type Work, workCreationJsonSchema } from "./works.ts";

const out = (o: Partial<Record<"works" | "ignored" | "needs_human", unknown[]>>) => ({ version: 1, works: [], ignored: [], needs_human: [], ...o });
const work = (key: string, cards: { id: string; part?: string | null }[]) => ({
  key,
  title: `Do ${key}`,
  summary: "Something.",
  rationale: "One card.",
  cards: cards.map((c) => ({ id: c.id, part: c.part ?? null })),
});

test("accepts every card placed once", () => {
  const r = validateWorkCreation(
    out({ works: [work("w1", [{ id: "a" }, { id: "b" }])], ignored: [{ card_id: "c", reason: "A question" }], needs_human: [{ card_ids: ["d"], question: "Which page?" }] }),
    ["a", "b", "c", "d"],
  );
  expect(r.ok).toBe(true);
});

test("a split card needs a part in each work", () => {
  const bad = validateWorkCreation(out({ works: [work("w1", [{ id: "a" }]), work("w2", [{ id: "a", part: "the API" }])] }), ["a"]);
  expect(bad.ok).toBe(false);
  if (!bad.ok) expect(bad.errors).toEqual(["works.w1: card a is in more than one work, so it needs a part"]);
  const good = validateWorkCreation(out({ works: [work("w1", [{ id: "a", part: "the UI" }]), work("w2", [{ id: "a", part: "the API" }])] }), ["a"]);
  expect(good.ok).toBe(true);
});

test("reports unknown, missing and double-placed cards", () => {
  const r = validateWorkCreation(out({ works: [work("w1", [{ id: "a" }, { id: "zz" }])], ignored: [{ card_id: "a", reason: "dup" }] }), ["a", "b"]);
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.errors).toContain("works.w1: card zz wasn't in the input");
    expect(r.errors).toContain("ignored: card a is also in a work");
    expect(r.errors).toContain("card b is missing: put it in a work, ignored or needs_human");
  }
});

test("rejects output that doesn't match the schema, and a work with no cards", () => {
  const r = validateWorkCreation({ version: 1, works: [{ ...work("w1", []), cards: [] }], ignored: [], needs_human: [] }, []);
  expect(r.ok).toBe(false);
  expect(validateWorkCreation("not json", []).ok).toBe(false);
  expect((workCreationJsonSchema() as { type: string }).type).toBe("object");
});

test("the JSON schema for claude has no $schema line (claude refuses draft 2020-12's)", () => {
  const s = workCreationJsonSchema();
  expect(s.$schema).toBeUndefined();
  expect(Object.keys(s)).toEqual(["type", "properties", "required", "additionalProperties"]);
  expect(JSON.stringify(s)).not.toContain("2020-12");
});

test("a work may depend on another here by key or on an existing work by number; not on itself, an unknown one or in a circle", () => {
  const dep = (k: string, ...on: string[]) => ({ ...work(k, [{ id: k }]), depends_on: on.map((w) => ({ work: w, reason: "needs it" })) });
  const ids = ["a", "b", "c"];
  const good = validateWorkCreation(out({ works: [dep("a"), dep("b", "a", "WO-4"), dep("c", "b")] }), ids, [4]);
  expect(good.ok).toBe(true);
  // Leaving it out is no dependency.
  expect(good.ok && good.value.works[0]!.depends_on).toEqual([]);
  const bad = validateWorkCreation(out({ works: [dep("a", "a"), dep("b", "zz", "WO-9"), dep("c")] }), ids, [4]);
  expect(bad.ok ? [] : bad.errors).toEqual([
    "works.a: depends on itself",
    'works.b: depends on "zz", which isn\'t a work here',
    "works.b: depends on WO-9, which isn't an open or in-review work",
  ]);
  const circle = validateWorkCreation(out({ works: [dep("a", "c"), dep("b", "a"), dep("c", "b")] }), ids);
  expect(circle.ok ? [] : circle.errors).toEqual(["works: the dependencies go round in a circle: a → c → b → a"]);
});

test("blockersOf: each dependency with its state", () => {
  const w = (o: Partial<Work>) => ({ id: "x", number: 1, title: "T", status: "pending", branch: null, prUrl: null, deps: [], ...o }) as Work;
  const a = w({ id: "a", number: 2, status: "active" });
  const b = w({ id: "b", number: 3, status: "delivered", branch: "factory/wo-3-b", prUrl: "https://github.com/o/r/pull/9" });
  const c = w({ id: "c", number: 4, status: "delivered" });
  const me = w({
    deps: [
      { workId: "a", reason: "uses its API", source: "grouping", mergedAt: null },
      { workId: "b", reason: "", source: "planning", mergedAt: null },
      { workId: "c", reason: "", source: "planning", mergedAt: 5 },
      { workId: "gone", reason: "", source: "planning", mergedAt: null },
    ],
  });
  expect(blockersOf(me, [a, b, c]).map((x) => [x.work.number, x.state, x.source])).toEqual([
    [2, "waiting", "grouping"],
    [3, "in review", "planning"],
    [4, "merged", "planning"],
  ]);
});
