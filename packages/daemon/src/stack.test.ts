import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Db, openDb } from "@factory/db";
import { git } from "@factory/git";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runKey, stackRoutes, writeStackScript } from "./stack.ts";
import type { Ctx } from "./server.ts";

const SECRET = "s3cret";
let db: Db;
let home: string;
let repo: string;
let call: (runId: string, key: string) => Promise<Response>;

async function branchWith(branch: string, from: string, file: string, text = `${file}\n`) {
  await git(repo, "checkout", "-q", "-B", branch, from);
  writeFileSync(join(repo, file), text);
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", file);
  await git(repo, "push", "-q", "origin", branch);
}

// WO-1 and WO-2 delivered on separate branches; WO-3 stacks them, its worktree on WO-2's branch, with a running
// Development run.
async function setup(o: { conflict?: boolean; stacks?: boolean; type?: string } = {}) {
  await branchWith("factory/wo-1-a", "main", "a.txt", o.conflict ? "one\n" : "a\n");
  await branchWith("factory/wo-2-b", "main", o.conflict ? "a.txt" : "b.txt", o.conflict ? "two\n" : "b\n");
  await git(repo, "checkout", "-q", "main");
  const pid = db.projects.create({ name: "p", repoPath: repo }).id;
  const s = db.settings.get(pid);
  db.settings.put(pid, { ...s, git: { ...s.git, baseBranch: "main" } });
  const mk = (title: string, branch: string | null) => {
    const w = db.works.create(pid, { title, summary: "", rationale: "", cards: [], contextSnapshot: "" });
    if (branch) {
      db.works.setStatus(w.id, "delivered");
      db.works.setCheckout(w.id, branch, "/nowhere");
    }
    return w;
  };
  const a = mk("A", "factory/wo-1-a");
  const b = mk("B", "factory/wo-2-b");
  const c = mk("C", null);
  db.works.setDeps(c.id, "grouping", [a, b].map((x) => ({ workId: x.id, reason: "" })));
  const tree = join(home, "wo-3");
  await git(repo, "worktree", "add", "-q", "-b", "factory/wo-3-c", tree, "origin/factory/wo-2-b");
  db.works.setCheckout(c.id, "factory/wo-3-c", tree);
  db.works.setStacks(c.id, o.stacks ?? true);
  db.jobs.enqueue({ projectId: pid, type: (o.type ?? "development") as "development", workId: c.id, maxAttempts: 2, dedupeKey: "d" });
  const dir = join(home, "run");
  mkdirSync(dir, { recursive: true });
  const { run } = db.jobs.claim("h", { agent: 1, shell: 1 }, { leaseMs: 60_000, dir: () => dir })!;
  const head = (await git(tree, "rev-parse", "HEAD")).out.trim();
  writeFileSync(join(dir, "head.txt"), `${head}\n`);
  return { run, tree, head, dir };
}

beforeEach(async () => {
  db = openDb(":memory:");
  home = mkdtempSync(join(tmpdir(), "stack-"));
  repo = join(home, "repo");
  await git(home, "init", "-q", "--bare", "-b", "main", join(home, "origin.git"));
  await git(home, "init", "-q", "-b", "main", repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"]]) await git(repo, "config", k!, v!);
  await git(repo, "remote", "add", "origin", join(home, "origin.git"));
  writeFileSync(join(repo, "README"), "x\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "first");
  await git(repo, "push", "-q", "origin", "main");
  let fn: ((c: Ctx) => Response | Promise<Response>) | null = null;
  stackRoutes((_m, _p, f, open) => {
    expect(open).toBe(true);
    fn = f;
  }, { db, secret: SECRET });
  call = (runId, key) => Promise.resolve(fn!({ req: new Request(`http://x/runs/${runId}/stack`, { method: "POST", headers: { "x-run-key": key } }), url: new URL("http://x"), params: { id: runId } }));
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

test("the script asks the daemon with the run's own key", () => {
  const path = writeStackScript(home, "http://127.0.0.1:7461", "r1", "k'1");
  const text = readFileSync(path, "utf8");
  expect(text).toContain("'X-Run-Key: k'\\''1' 'http://127.0.0.1:7461/runs/r1/stack'");
  expect(Bun.spawnSync(["sh", "-n", path]).exitCode).toBe(0);
  expect(runKey(SECRET, "r1")).not.toBe(runKey(SECRET, "r2"));
});

test("a running Development run merges the blockers its branch lacks; its start moves past the merges", async () => {
  const { run, tree, head, dir } = await setup();
  expect((await call(run.id, "wrong")).status).toBe(401);
  const r = await call(run.id, runKey(SECRET, run.id));
  expect(r.status).toBe(200);
  expect(await r.text()).toBe("Merged WO-1's branch factory/wo-1-a into factory/wo-3-c.\n");
  expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("a\n");
  const now = (await git(tree, "rev-parse", "HEAD")).out.trim();
  expect(now).not.toBe(head);
  // Development's finish keeps factory's merge.
  expect(readFileSync(join(dir, "head.txt"), "utf8").trim()).toBe(now);
  expect(await (await call(run.id, runKey(SECRET, run.id))).text()).toContain("Nothing to merge");
});

test("a conflict leaves the branch as it was and names the files", async () => {
  const { run, tree, head } = await setup({ conflict: true });
  const r = await call(run.id, runKey(SECRET, run.id));
  expect(r.status).toBe(409);
  expect(await r.text()).toContain("Merging WO-1's branch factory/wo-1-a conflicts in:\na.txt");
  expect((await git(tree, "rev-parse", "HEAD")).out.trim()).toBe(head);
  expect((await git(tree, "status", "--porcelain")).out.trim()).toBe("");
});

test("only for a work that stacks, from its running Development run", async () => {
  const off = await setup({ stacks: false });
  expect((await call(off.run.id, runKey(SECRET, off.run.id))).status).toBe(409);
});

test("not from another stage's run", async () => {
  const t = await setup({ type: "testing" });
  expect(await (await call(t.run.id, runKey(SECRET, t.run.id))).text()).toContain("Only a running Development run");
});
