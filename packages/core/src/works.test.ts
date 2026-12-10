import { expect, test } from "bun:test";
import { validateWorkCreation, workCreationJsonSchema } from "./works.ts";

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
