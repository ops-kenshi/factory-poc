import { expect, test } from "bun:test";
import {
  givenTo,
  hasSecret,
  type KnowledgeChange,
  type KnowledgeContent,
  type KnowledgeEntry,
  learnDrafts,
  learnJsonSchema,
  planKnowledgeRestore,
  pruneDrafts,
  redactSecrets,
  selectForRun,
  settingContent,
  settingEntryId,
  shortlist,
  validateLearn,
  validatePrune,
} from "./knowledge.ts";
import { defaultSettings } from "./settings.ts";

const content = (o: Partial<KnowledgeContent> = {}): KnowledgeContent => ({ kind: "context", title: "T", summary: "s", body: "b", jobs: [], pinned: false, archived: false, ...o });
const entry = (id: string, o: Partial<KnowledgeEntry> = {}): KnowledgeEntry => ({ ...content({ title: `Title ${id}`, body: `body of ${id}` }), id, projectId: "p", createdBy: "learn", seen: 0, createdAt: 0, updatedAt: 0, reviewedAt: null, ...o });
const change = (seq: number, entryId: string, before: KnowledgeContent | null, after: KnowledgeContent, state: KnowledgeChange["state"] = "applied"): KnowledgeChange => ({
  seq, id: `c${seq}`, entryId, projectId: "p", action: "edit", actor: "learn", reason: "", before, after, state, workId: null, runId: null, at: seq,
});

test("a restore puts entries and settings back; later ones are archived, proposals don't count", () => {
  const [a1, a2, b1] = [content({ body: "one" }), content({ body: "two" }), content({ title: "B" })];
  const [old, now] = [settingContent("worktree.setup", ""), settingContent("worktree.setup", "bun install")];
  const key = settingEntryId("worktree.setup");
  const changes = [change(1, "a", null, a1), change(2, "a", a1, a2), change(3, "b", null, b1), change(4, "c", null, content(), "proposed"), change(5, key, old, now)];
  expect(planKnowledgeRestore(changes, 1)).toEqual([
    { entryId: "a", from: a2, to: a1 },
    { entryId: "b", from: b1, to: { ...b1, archived: true } },
    { entryId: key, from: now, to: old },
  ]);
  expect(planKnowledgeRestore(changes, 5)).toEqual([]);
});

test("a run gets limitations first, then pinned entries, then its project's, up to the cap; never others' entries", () => {
  const body = "x".repeat(100);
  const entries = [
    entry("global", { projectId: null, body, updatedAt: 9 }),
    entry("mine", { body }),
    entry("pinned", { projectId: null, body, pinned: true }),
    entry("limit", { projectId: null, kind: "limitation" }),
    entry("other", { projectId: "q" }),
    entry("gone", { archived: true }),
    entry("testing-only", { jobs: ["testing"] }),
    entry("learn-only", { jobs: ["learn"] }),
    entry("script", { kind: "script" }),
  ];
  const got = selectForRun(entries, { job: "planning", projectId: "p", cap: 230 });
  expect(got.context.map((e) => e.id)).toEqual(["limit", "pinned"]);
  expect(got.more.map((e) => e.id)).toEqual(["mine", "global"]);
  expect(got.scripts.map((e) => e.id)).toEqual(["script"]);
  // Learn gets only what names it.
  expect(selectForRun(entries, { job: "learn", projectId: "p" }).context.map((e) => e.id)).toEqual(["learn-only"]);
});

const text = { title: "New", summary: "When", body: "Do it.", reason: "It failed." };
const answer = (o: object = {}) => ({ version: 1, add: [], edit: [], confirm: [], settings: [], ...o });
const add = (o: object = {}) => ({ scope: "project", kind: "context", jobs: [], ...text, ...o });
const given = (o: object = {}) => ({ entries: [entry("a"), entry("b"), entry("pin", { pinned: true })], full: ["a", "pin"], projectId: "p", settings: defaultSettings(), decided: [] as KnowledgeChange[], ...o });
const errors = (output: unknown, o = given()) => {
  const v = validateLearn(output, o);
  return v.ok ? "" : v.errors.join("\n");
};

test("a learn answer may be empty, and is refused when it breaks a rule", () => {
  expect(errors(answer())).toBe("");
  expect(errors(answer({ add: [add(), add({ title: "Two", scope: "global", kind: "limitation" })], edit: [{ id: "a", ...text }], confirm: ["b"] }))).toBe("");
  expect(errors(answer({ confirm: ["a", "b", "a", "b", "a", "b"] }))).toContain("at most 5");
  expect(errors(answer({ add: [add({ kind: "limitation" })] }))).toContain("always global");
  expect(errors(answer({ add: [add({ kind: "script" })] }))).toContain("#! line");
  expect(errors(answer({ add: [add({ title: "title A!" })] }))).toContain("has that title already");
  expect(errors(answer({ add: [add({ body: "x".repeat(2_001) })] }))).toContain("over 2000");
  expect(errors(answer({ edit: [{ id: "b", ...text }] }))).toContain("weren't shown its body");
  expect(errors(answer({ edit: [{ id: "pin", ...text }] }))).toContain("pinned");
  expect(errors(answer({ confirm: ["nope"] }))).toContain("no such entry");
  // Turned down before.
  const no = { ...change(1, "x", null, content({ title: "New" }), "rejected"), action: "add" as const };
  expect(errors(answer({ add: [add()] }), given({ decided: [no] }))).toContain("rejected already");
});

test("only the settings factory may change can be proposed, with a new value", () => {
  const set = (key: string, value: string) => errors(answer({ settings: [{ key, value, reason: "r" }] }));
  expect(set("worktree.setup", "bun install")).toBe("");
  expect(set("worktree.setup", "")).toContain("its value already");
  expect(set("agent.allowBash", "Bash(*)")).not.toBe("");
});

test("scripts and settings wait for you; context and limitations don't", () => {
  const v = validateLearn(answer({ add: [add(), add({ title: "S", kind: "script", body: "#!/bin/sh\nls" })], settings: [{ key: "agent.testCommand", value: "bun test", reason: "r" }] }), given());
  if (!v.ok) throw new Error(v.errors.join());
  expect(learnDrafts(v.value, given()).map((d) => [d.after.kind, d.proposed])).toEqual([["context", false], ["script", true], ["setting", true]]);
});

test("things that look like secrets are found and cut out; variables and placeholders aren't", () => {
  // Put together here, so the file holds nothing that looks like one.
  const token = ["ghp", "a1".repeat(12)].join("_");
  expect(hasSecret(`use ${token}`)).toBe(true);
  expect(redactSecrets(`use ${token} now`)).toBe("use [redacted] now");
  expect(hasSecret(["API_KEY", "abc12345xyz"].join("="))).toBe(true);
  expect(hasSecret("API_KEY=$FACTORY_KEY1 and TOKEN=<your-token-1>, token: required")).toBe(false);
});

test("the shortlist starts with near-duplicates, then uncalled scripts, then the longest unreviewed, up to its limits", () => {
  const same = "run the seed command before the suite starts every time";
  const entries = [
    entry("new", { createdAt: 50, body: "alpha" }),
    entry("old", { createdAt: 1, body: "bravo" }),
    entry("script", { kind: "script", createdAt: 40, body: "charlie" }),
    entry("d1", { createdAt: 60, title: "Seed", body: same }),
    entry("d2", { createdAt: 61, title: "Seed first", body: same }),
    entry("pin", { pinned: true }),
  ];
  expect(shortlist(entries, new Map()).full.map((e) => e.id)).toEqual(["d1", "d2", "script", "old", "new"]);
  const few = shortlist(entries, new Map(), { entries: 2, chars: 1_000 });
  expect(few.full.map((e) => e.id)).toEqual(["d1", "d2"]);
  expect(few.rest.map((e) => e.id).sort()).toEqual(["new", "old", "pin", "script"]);
});

test("a prune answer touches only its shortlist; a merge keeps one entry and archives the rest", () => {
  const entries = [entry("a", { jobs: ["testing"] }), entry("b", { jobs: ["planning"] }), entry("s", { kind: "script", body: "#!/bin/sh" }), entry("pin", { pinned: true })];
  const prune = (o: object) => validatePrune({ version: 1, archive: [], merge: [], edit: [], ...o }, entries);
  const bad = (o: object) => {
    const v = prune(o);
    return v.ok ? "" : v.errors.join("\n");
  };
  expect(bad({ archive: [{ id: "elsewhere", reason: "r" }] })).toContain("wasn't among");
  expect(bad({ archive: [{ id: "pin", reason: "r" }] })).toContain("pinned");
  expect(bad({ merge: [{ ids: ["a", "s"], ...text }] })).toContain("scripts can't be merged");
  expect(bad({ archive: [{ id: "a", reason: "r" }], edit: [{ id: "a", ...text }] })).toContain("listed twice");
  const v = prune({ merge: [{ ids: ["a", "b"], ...text }], archive: [{ id: "s", reason: "unused" }] });
  if (!v.ok) throw new Error(v.errors.join());
  expect(pruneDrafts(v.value, entries).map((d) => [d.entryId, d.action, d.after.archived, d.after.jobs.join()])).toEqual([
    ["s", "archive", true, ""],
    ["a", "edit", false, "planning,testing"],
    ["b", "archive", true, "planning"],
  ]);
});

test("the answer's JSON schema has no $schema, as claude's --json-schema needs", () => {
  expect(learnJsonSchema()).toMatchObject({ type: "object" });
  expect(learnJsonSchema().$schema).toBeUndefined();
});

test("givenTo is the steps whose agents get an entry, as runs are given them", () => {
  expect(givenTo(content())).toEqual(["work-creation", "planning", "development", "testing"]);
  expect(givenTo(content({ jobs: ["learn", "planning"] }))).toEqual(["planning", "learn"]);
  // Only the steps with Bash run scripts.
  expect(givenTo(content({ kind: "script" }))).toEqual(["development", "testing"]);
  expect(givenTo(content({ kind: "script", jobs: ["planning"] }))).toEqual([]);
  expect(givenTo({ ...content({ jobs: ["prune"] }), preset: true })).toEqual(["prune"]);
  // A limitation reaches the steps it names, so they plan around it.
  expect(givenTo(content({ kind: "limitation", jobs: ["planning"] }))).toEqual(["planning"]);
  expect(givenTo(content({ archived: true }))).toEqual([]);
  expect(givenTo(settingContent("agent.testCommand", ""))).toEqual([]);
  // What givenTo says is what a run of that step is given.
  const e = entry("x", { jobs: ["testing"] });
  for (const job of ["planning", "testing"] as const) expect(selectForRun([e], { job, projectId: "p" }).context.length > 0).toBe(givenTo(e).includes(job));
});
