import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Job, Run } from "@factory/core";
import { type Db, openDb } from "@factory/db";
import { git } from "@factory/git";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupHandlers } from "./cleanup.ts";

let db: Db;
let home: string;
let repo: string;
let pid: string;
const run = {} as Run;

beforeEach(async () => {
  db = openDb(":memory:");
  home = mkdtempSync(join(tmpdir(), "cleanup-"));
  repo = join(home, "repo");
  await git(home, "init", "-q", "-b", "main", repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) await git(repo, "config", k!, v!);
  writeFileSync(join(repo, "README"), "x\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "first");
  pid = db.projects.create({ name: "p", repoPath: repo }).id;
});

afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

// A delivered work with its worktree on its own branch, and a file copied in (as .env would be).
async function deliveredWork(o: { pr?: string } = {}) {
  const w = db.works.create(pid, { title: "A", summary: "", rationale: "", cards: [], contextSnapshot: "" });
  const tree = join(home, "wo-1");
  await git(repo, "worktree", "add", "-q", "-b", "factory/wo-1-a", tree, "main");
  writeFileSync(join(tree, ".env"), "SECRET=1\n");
  db.works.setCheckout(w.id, "factory/wo-1-a", tree);
  db.works.setStatus(w.id, "delivered");
  if (o.pr) db.works.setPr(w.id, o.pr);
  return { w, tree };
}

const jobOf = (o: Partial<Job>) => ({ id: "j", projectId: pid, workId: null, payload: {}, ...o }) as Job;

test("cleanup runs the teardown, removes the worktree and the local branch, and says so", async () => {
  const { w, tree } = await deliveredWork();
  const s = db.settings.get(pid);
  db.settings.put(pid, { ...s, worktree: { ...s.worktree, teardown: `echo "$FACTORY_BRANCH" > ${join(home, "torn")}` } });
  const v = await cleanupHandlers({ db, gh: null }).cleanup.run(jobOf({ type: "cleanup", workId: w.id }), run);
  expect(v.ok).toBe(true);
  expect(readFileSync(join(home, "torn"), "utf8").trim()).toBe("factory/wo-1-a");
  expect(existsSync(tree)).toBe(false);
  expect((await git(repo, "show-ref", "--verify", "--quiet", "refs/heads/factory/wo-1-a")).ok).toBe(false);
  expect(v.ok && v.events).toEqual([expect.objectContaining({ kind: "work.cleaned_up", workId: w.id })]);
});

test("cleanup is safe to run again once everything is gone", async () => {
  const { w } = await deliveredWork();
  const h = cleanupHandlers({ db, gh: null }).cleanup;
  expect((await h.run(jobOf({ type: "cleanup", workId: w.id }), run)).ok).toBe(true);
  expect((await h.run(jobOf({ type: "cleanup", workId: w.id }), run)).ok).toBe(true);
});

test("pr-check reports merged and closed PRs, not open ones", async () => {
  const a = await deliveredWork({ pr: "https://github.com/o/r/pull/1" });
  const b = db.works.create(pid, { title: "B", summary: "", rationale: "", cards: [], contextSnapshot: "" });
  db.works.setStatus(b.id, "delivered");
  db.works.setPr(b.id, "https://github.com/o/r/pull/2");
  const c = db.works.create(pid, { title: "C", summary: "", rationale: "", cards: [], contextSnapshot: "" });
  db.works.setStatus(c.id, "delivered");
  db.works.setPr(c.id, "https://github.com/o/r/pull/3");
  // A stand-in gh: PR 1 merged, 2 open, 3 closed.
  const gh = join(home, "gh");
  writeFileSync(gh, '#!/bin/sh\ncase "$3" in *1) echo MERGED ;; *2) echo OPEN ;; *) echo CLOSED ;; esac\n');
  chmodSync(gh, 0o755);
  const v = await cleanupHandlers({ db, gh })["pr-check"].run(jobOf({ type: "pr-check" }), run);
  const events = v.ok ? (v.events ?? []) : [];
  expect(events).toHaveLength(2);
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "work.pr_closed", workId: a.w.id, payload: { state: "MERGED" } }),
      expect.objectContaining({ kind: "work.pr_closed", workId: c.id, payload: { state: "CLOSED" } }),
    ]),
  );
});

test("pr-check without gh fails and says why", async () => {
  const v = await cleanupHandlers({ db, gh: null })["pr-check"].run(jobOf({ type: "pr-check" }), run);
  expect(v).toEqual({ ok: false, error: expect.stringContaining("gh") });
});
