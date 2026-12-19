import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Db, openDb } from "@factory/db";
import { git } from "@factory/git";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBase, toStack } from "./deps.ts";

let db: Db;
let pid: string;
let home: string;
let repo: string;

// A commit on `branch`, made from `from`, pushed to origin.
async function branchWith(branch: string, from: string, file: string) {
  await git(repo, "checkout", "-q", "-B", branch, from);
  writeFileSync(join(repo, file), `${file}\n`);
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", file);
  await git(repo, "push", "-q", "origin", branch);
}

const work = (title: string, o: { status?: "pending" | "active" | "delivered"; branch?: string; pr?: string } = {}) => {
  const w = db.works.create(pid, { title, summary: "", rationale: "", cards: [], contextSnapshot: "" });
  if (o.status) db.works.setStatus(w.id, o.status);
  if (o.branch) db.works.setCheckout(w.id, o.branch, "/nowhere");
  if (o.pr) db.works.setPr(w.id, o.pr);
  return db.works.get(w.id)!;
};
const resolve = (w: { id: string }, gh: string | null = null) => resolveBase(db, db.works.get(w.id)!, { root: repo, base: "main", gh });

beforeEach(async () => {
  db = openDb(":memory:");
  pid = db.projects.create({ name: "p", repoPath: "/repo" }).id;
  home = mkdtempSync(join(tmpdir(), "deps-"));
  repo = join(home, "repo");
  await git(home, "init", "-q", "--bare", "-b", "main", join(home, "origin.git"));
  await git(home, "init", "-q", "-b", "main", repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) await git(repo, "config", k!, v!);
  await git(repo, "remote", "add", "origin", join(home, "origin.git"));
  writeFileSync(join(repo, "README"), "x\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "first");
  await git(repo, "push", "-q", "origin", "main");
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

test("no dependencies: the base branch", async () => {
  expect(await resolve(work("Alone"))).toMatchObject({ kind: "base", branch: "main", ref: "origin/main", on: null });
});

test("a dependency not delivered yet: waiting", async () => {
  const a = work("Add the API", { status: "active", branch: "factory/wo-1-api" });
  const b = work("Call the API");
  db.works.setDeps(b.id, "grouping", [{ workId: a.id, reason: "calls its endpoint" }]);
  expect(await resolve(b)).toEqual({ kind: "waiting", why: "WO-2 waits for WO-1 (Add the API), calls its endpoint to be delivered" });
});

test("one in review: its branch; once it's on main, main again and noted as merged", async () => {
  await branchWith("factory/wo-1-api", "main", "api");
  const a = work("Add the API", { status: "delivered", branch: "factory/wo-1-api" });
  const b = work("Call the API");
  db.works.setDeps(b.id, "planning", [{ workId: a.id, reason: "" }]);
  const stacked = await resolve(b);
  expect(stacked).toMatchObject({ kind: "base", branch: "factory/wo-1-api", ref: "origin/factory/wo-1-api" });
  expect(stacked.kind === "base" && stacked.on?.number).toBe(1);

  await git(repo, "checkout", "-q", "main");
  await git(repo, "merge", "-q", "--ff-only", "factory/wo-1-api");
  await git(repo, "push", "-q", "origin", "main");
  expect(await resolve(b)).toMatchObject({ kind: "base", branch: "main", on: null });
  expect(db.works.get(b.id)!.deps[0]!.mergedAt).not.toBeNull();
});

test("a PR merged by squash counts as merged, by gh", async () => {
  await branchWith("factory/wo-1-api", "main", "api");
  const a = work("Add the API", { status: "delivered", branch: "factory/wo-1-api", pr: "https://github.com/o/r/pull/4" });
  const b = work("Call the API");
  db.works.setDeps(b.id, "planning", [{ workId: a.id, reason: "" }]);
  const gh = join(home, "gh");
  writeFileSync(gh, "#!/bin/sh\necho MERGED\n");
  chmodSync(gh, 0o755);
  expect(await resolve(b, gh)).toMatchObject({ kind: "base", branch: "main" });
});

test("two in review on separate branches: blocked; stacked one on the other: the top one", async () => {
  await branchWith("factory/wo-1-a", "main", "a");
  await branchWith("factory/wo-2-b", "main", "b");
  const a = work("A", { status: "delivered", branch: "factory/wo-1-a" });
  const b = work("B", { status: "delivered", branch: "factory/wo-2-b" });
  const c = work("C");
  db.works.setDeps(c.id, "grouping", [
    { workId: a.id, reason: "" },
    { workId: b.id, reason: "" },
  ]);
  expect(await resolve(c)).toEqual({
    kind: "blocked",
    why: "WO-3 needs WO-1 and WO-2, which are on separate branches still in review: merge all but one, or stack them on one another",
  });

  await branchWith("factory/wo-2-b", "factory/wo-1-a", "b");
  await git(repo, "push", "-q", "-f", "origin", "factory/wo-2-b");
  expect(await resolve(c)).toMatchObject({ kind: "base", branch: "factory/wo-2-b" });
});

test("let go on, a work stacks them: it starts from the one holding the most, the newest first, and merges in the rest", async () => {
  await branchWith("factory/wo-1-a", "main", "a");
  await branchWith("factory/wo-2-b", "main", "b");
  await branchWith("factory/wo-3-c", "factory/wo-2-b", "c");
  const a = work("A", { status: "delivered", branch: "factory/wo-1-a" });
  const b = work("B", { status: "delivered", branch: "factory/wo-2-b" });
  const c = work("C", { status: "delivered", branch: "factory/wo-3-c" });
  const d = work("D");
  db.works.setDeps(d.id, "grouping", [a, b, c].map((x) => ({ workId: x.id, reason: "" })));
  expect(await resolve(d)).toMatchObject({ kind: "blocked" });

  db.works.setStacks(d.id, true);
  const choice = await resolve(d);
  // WO-3 holds WO-2, so it's the base; WO-1 is left to merge in.
  expect(choice).toMatchObject({ kind: "base", branch: "factory/wo-3-c", on: { number: 3 } });
  expect(choice.kind === "base" && choice.stack!.map((x) => x.number)).toEqual([1]);
  expect((await toStack(db, db.works.get(d.id)!, { root: repo, base: "main", head: "origin/factory/wo-3-c" })).map((x) => x.number)).toEqual([1]);
  // Once a branch holds them all, nothing is left to merge.
  await git(repo, "checkout", "-q", "-B", "top", "origin/factory/wo-3-c");
  await git(repo, "merge", "-q", "--no-edit", "origin/factory/wo-1-a");
  expect(await toStack(db, db.works.get(d.id)!, { root: repo, base: "main", head: "top" })).toEqual([]);
});
