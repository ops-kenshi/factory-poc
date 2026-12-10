import { describe, expect, test } from "bun:test";
import { levenshtein, rank, similarity, suggestRoles, tokens } from "./roles.ts";

const names = (r: ReturnType<typeof suggestRoles>) =>
  Object.fromEntries(Object.entries(r).map(([role, m]) => [role, m?.status ?? null]));

describe("tokens", () => {
  test("lowercases, drops punctuation and stopwords, maps synonyms", () => {
    expect(tokens("Ready for AI!")).toEqual(["ready", "ai"]);
    expect(tokens("In Progress")).toEqual(["working"]);
    expect(tokens("QA / Review")).toEqual(["human"]);
    expect(tokens("Done")).toEqual(["complete"]);
  });
});

describe("levenshtein", () => {
  test("counts single-character edits", () => {
    expect(levenshtein("kitten", "sitting")).toBe(3);
    expect(levenshtein("", "abc")).toBe(3);
    expect(levenshtein("same", "same")).toBe(0);
  });
});

describe("similarity", () => {
  test("is 1 for the role's own name, any case", () => {
    expect(similarity("ready_for_ai", { status: "READY FOR AI" })).toBe(1);
  });
  test("gives complete a bonus for a closed status", () => {
    expect(similarity("complete", { status: "archived", type: "closed" })).toBeGreaterThan(
      similarity("complete", { status: "archived" }),
    );
  });
});

describe("suggestRoles", () => {
  test("maps exact names", () => {
    const r = suggestRoles([
      { status: "to do" },
      { status: "ready for ai" },
      { status: "ai working" },
      { status: "ready for human" },
      { status: "complete", type: "closed" },
    ]);
    expect(names(r)).toEqual({
      ready_for_ai: "ready for ai",
      ai_working: "ai working",
      ready_for_human: "ready for human",
      complete: "complete",
    });
  });

  test("maps synonyms and reordered words", () => {
    const r = suggestRoles([
      { status: "backlog" },
      { status: "AI ready" },
      { status: "AI in progress" },
      { status: "in review" },
      { status: "done", type: "done" },
    ]);
    expect(names(r)).toEqual({
      ready_for_ai: "AI ready",
      ai_working: "AI in progress",
      ready_for_human: "in review",
      complete: "done",
    });
  });

  test("never gives one status to two roles", () => {
    const r = suggestRoles([{ status: "ai" }, { status: "closed", type: "closed" }]);
    const picked = Object.values(r).filter(Boolean).map((m) => m!.status);
    expect(new Set(picked).size).toBe(picked.length);
  });

  test("leaves a role empty when nothing is close enough", () => {
    const r = suggestRoles([{ status: "Open" }, { status: "Closed", type: "closed" }]);
    expect(r.ready_for_ai).toBeNull();
    expect(r.ai_working).toBeNull();
    expect(r.complete?.status).toBe("Closed");
  });
});

describe("rank", () => {
  test("orders statuses best first", () => {
    expect(rank("ai_working", [{ status: "blocked" }, { status: "AI WIP" }, { status: "in progress" }]).map((m) => m.status)).toEqual([
      "AI WIP",
      "in progress",
      "blocked",
    ]);
  });
});
