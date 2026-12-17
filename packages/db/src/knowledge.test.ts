import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type KnowledgeContent, contentOf } from "@factory/core";
import { migrate } from "./db.ts";
import { KnowledgeConflict, MIGRATIONS, openDb } from "./index.ts";

const FIRST = "what-knowledge-is-for";
const content = (body: string, o: Partial<KnowledgeContent> = {}): KnowledgeContent => ({ kind: "context", title: body, summary: "", body, jobs: [], pinned: false, archived: false, ...o });
function setup() {
  const db = openDb(":memory:");
  const p = db.projects.create({ name: "atlas", repoPath: "/tmp/atlas" });
  const add = (body: string, projectId: string | null = p.id) =>
    db.knowledge.write({ entryId: null, projectId, action: "add", before: null, after: content(body), reason: "", proposed: false }, { actor: "learn" });
  return { db, p, add, bodies: () => db.knowledge.list(p.id).filter((e) => e.id !== FIRST && !e.archived).map((e) => e.body).sort() };
}

test("the migration keeps what a version 5 db holds, and adds the first entry with its history", () => {
  const sqlite = new Database(":memory:", { strict: true });
  for (const m of MIGRATIONS.slice(0, 5)) sqlite.exec(m);
  sqlite.exec("PRAGMA user_version = 5; INSERT INTO projects(id, name, repo_path, created_at) VALUES ('p', 'atlas', '/x', 1)");
  migrate(sqlite);
  expect(sqlite.query("SELECT name FROM projects").all()).toEqual([{ name: "atlas" }]);
  const { db } = setup();
  expect(db.knowledge.get(FIRST)).toMatchObject({ projectId: null, pinned: true, jobs: ["learn", "prune"], createdBy: "user" });
  expect(db.knowledge.changes(null).map((c) => c.after)).toEqual([contentOf(db.knowledge.get(FIRST)!)]);
});

test("a restore is itself undone by another, and leaves the other scope alone", () => {
  const { db, p, add, bodies } = setup();
  const one = add("one");
  add("two");
  add("shared", null);
  const before = db.knowledge.changes(p.id)[0]!.seq;
  expect(db.knowledge.restore(p.id, one.seq)).toBe(1);
  expect(bodies()).toEqual(["one", "shared"]);
  db.knowledge.restore(p.id, before);
  expect(bodies()).toEqual(["one", "shared", "two"]);
});

test("a proposal has no effect until approved, and can't be once its entry changed", () => {
  const { db, p, add, bodies } = setup();
  const script = content("#!/bin/sh\nls", { kind: "script", title: "ls" });
  const c = db.knowledge.write({ entryId: null, projectId: p.id, action: "add", before: null, after: script, reason: "r", proposed: true }, { actor: "learn", runId: "r1" });
  expect(bodies()).toEqual([]);
  expect(db.knowledge.proposed(p.id).map((x) => x.id)).toEqual([c.id]);
  expect(db.knowledge.approve(c)).toMatchObject({ state: "applied", actor: "learn", runId: "r1", entryId: c.entryId });
  expect(bodies()).toEqual([script.body]);
  expect(db.knowledge.proposed(p.id)).toEqual([]);
  expect(() => db.knowledge.approve(c)).toThrow(KnowledgeConflict);

  const e = db.knowledge.get(add("old").entryId)!;
  const edit = { entryId: e.id, projectId: p.id, action: "edit" as const, before: contentOf(e), reason: "" };
  const late = db.knowledge.write({ ...edit, after: content("theirs"), proposed: true }, { actor: "prune" });
  db.knowledge.write({ ...edit, after: content("yours"), proposed: false }, { actor: "user" });
  expect(() => db.knowledge.approve(late)).toThrow(KnowledgeConflict);
  // It still waits, to be turned down.
  expect(db.knowledge.getChange(late.id)!.state).toBe("proposed");
});

test("an agent slot goes to real work before learn, and a learn job doesn't hold up its work", () => {
  const { db, p } = setup();
  const w = db.works.create(p.id, { title: "W", summary: "", rationale: "", cards: [], contextSnapshot: "" });
  const queue = (type: string, at: number) => db.jobs.enqueue({ projectId: p.id, type, workId: w.id, maxAttempts: 1, dedupeKey: type }, at);
  const claim = (agent: number) => db.jobs.claim("me", { agent, shell: 1 }, { leaseMs: 1_000, dir: (id) => id })?.job.type;
  queue("learn", 1);
  queue("planning", 2);
  expect(claim(1)).toBe("planning");
  db.jobs.setState(db.jobs.ofWork(w.id).find((j) => j.type === "planning")!.id, "succeeded");
  expect(claim(1)).toBe("learn");
  queue("delivery", 3);
  expect(claim(1)).toBe("delivery");
});
