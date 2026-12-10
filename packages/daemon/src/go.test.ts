// "go" end to end on a throwaway repo: cards move to "ai working", the worktree is made, and Planning, Development
// and Testing run through a fake launcher ("Claude" is the test). The daemon's commits, the gate and failures.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type AgentSpec, type Launcher, readExitCode } from "@factory/agent";
import { connect } from "@factory/clickup";
import type { Project, Work } from "@factory/core";
import { git } from "@factory/git";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon.ts";

const moved: string[] = [];
const fakeFetch = async (url: string, init?: RequestInit) => {
  const u = new URL(url);
  if (init?.method === "PUT") {
    moved.push(`${u.pathname.split("/").at(-1)}→${JSON.parse(String(init.body)).status}`);
    return Response.json({});
  }
  if (u.pathname.endsWith("/folder/F1/list")) return Response.json({ lists: [] });
  return new Response("not found", { status: 404 });
};

const started: AgentSpec[] = [];
const launcher: Launcher = {
  async start(spec) {
    mkdirSync(spec.dir, { recursive: true });
    started.push(spec);
    return { tmuxSession: spec.session };
  },
  state: (dir) => {
    const code = readExitCode(dir);
    return code === null ? { state: "running" } : { state: "exited", exitCode: code };
  },
  kill: () => {},
};
const done = (spec: AgentSpec, exitCode = 0) => {
  writeFileSync(join(spec.dir, "events.jsonl"), `${JSON.stringify({ type: "result", is_error: false, result: "" })}\n`);
  writeFileSync(join(spec.dir, "exit_code"), String(exitCode));
};
// The file a stage was told to write.
const noteFile = (spec: AgentSpec) => spec.prompt.match(/Write the \w+ to: (.+)/)![1]!.trim();

let home: string;
let repo: string;
let daemon: Daemon;
let project: Project;
let work: Work;
const api = (path: string, init: RequestInit = {}) =>
  daemon.fetch(new Request(`http://factory.test${path}`, { ...init, headers: { authorization: `Bearer ${daemon.secret}`, "content-type": "application/json" } }));
const read = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;

// Ticks the daemon until `ok` holds (shell jobs and git run in the background).
async function until(ok: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await ok()) return;
    daemon.tick();
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const current = () => daemon.db.works.get(work.id)!;

beforeEach(async () => {
  moved.length = 0;
  started.length = 0;
  home = realpathSync(mkdtempSync(join(tmpdir(), "factory-go-")));
  repo = join(home, "repo");
  await git(home, "init", "-q", "-b", "main", repo);
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@example.com");
  writeFileSync(join(repo, "README.md"), "hi\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "init");
  // Untracked and not ignored: copied into the worktree, and must never be committed.
  writeFileSync(join(repo, ".env"), "NAME=value\n");

  daemon = startDaemon(
    { home: join(home, "state"), port: 0, tokenSource: "cards-keychain", syncOverlapMs: 0 },
    { clickup: async () => connect("pk_test", fakeFetch as never), listen: false, loop: false, launcher },
  );
  project = await read<Project>(
    api("/projects", {
      method: "POST",
      body: JSON.stringify({
        name: "atlas",
        repoPath: repo,
        settings: {
          clickup: { folderId: "F1" },
          statuses: { "ready for ai": "ready", "ai working": "doing", "ready for human": "review" },
          agent: { testCommand: "test -f feature.txt && test -f feature.test.txt" },
          worktree: { copy: [".env"] },
        },
      }),
    }),
  );
  daemon.db.cards.upsert(project.id, { id: "c1", custom_id: "PROJ-1", name: "Add the feature", url: "u", list: { id: "L1" }, status: { status: "ready" }, date_updated: "1" });
  work = daemon.db.works.create(project.id, { title: "Add the feature", summary: "Adds it.", rationale: "", cards: [{ cardId: "c1", part: null }], contextSnapshot: "" });
});
afterEach(() => {
  daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

test("go runs the stages in order, commits as the daemon, and gates on the tests", async () => {
  expect((await api(`/works/${work.id}/go`, { method: "POST" })).status).toBe(202);
  await until(() => started.length === 1, "planning to start");
  expect(moved).toEqual(["c1→doing"]);
  const w = current();
  expect(w).toMatchObject({ status: "active", branch: "factory/wo-1-add-the-feature" });
  expect(existsSync(join(w.worktreePath!, ".env"))).toBe(true);
  expect(w.stages.map((s) => `${s.name}:${s.state}`)).toEqual(["planning:running", "development:pending", "testing:pending", "delivery:pending"]);

  // Planning reads only, and writes its plan outside the repo.
  const plan = started[0]!;
  expect(plan.cwd).toBe(w.worktreePath!);
  expect(plan.claude.tools).toBe("Read,Glob,Grep,Write");
  expect(plan.prompt).toContain('<card id="c1" custom_id="PROJ-1">');
  writeFileSync(noteFile(plan), "## Goal\nAdd it.");
  done(plan);
  await until(() => started.length === 2, "development to start");

  // Development edits, and commits on its own (which the daemon undoes and redoes).
  const dev = started[1]!;
  expect(dev.prompt).toContain("## Goal\nAdd it.");
  writeFileSync(join(dev.cwd, "feature.txt"), "feature\n");
  await git(dev.cwd, "add", "feature.txt");
  await git(dev.cwd, "commit", "-q", "-m", "claude's own commit");
  writeFileSync(noteFile(dev), "Add the feature file\n\nAdded feature.txt.");
  done(dev);
  await until(() => started.length === 3, "testing to start");

  const tst = started[2]!;
  expect(tst.prompt).toContain("feature.txt");
  writeFileSync(join(tst.cwd, "feature.test.txt"), "ok\n");
  writeFileSync(noteFile(tst), "Cover the feature file\n\nAll green.");
  done(tst);
  await until(() => current().status === "waiting", "the work to finish testing");

  const end = current();
  expect(end.waitingReason).toContain("Tested");
  expect(end.stages.map((s) => s.state)).toEqual(["passed", "passed", "passed", "pending"]);
  const log = await git(end.worktreePath!, "log", "--format=%s", "main..HEAD");
  expect(log.out.split("\n")).toEqual([":white_check_mark: [PROJ-1] Cover the feature file", ":sparkles: [PROJ-1] Add the feature file"]);
  const files = await git(end.worktreePath!, "ls-tree", "-r", "--name-only", "HEAD");
  expect(files.out.split("\n")).not.toContain(".env");
  const plan2 = await read<{ content: string }>(api(`/works/${work.id}/artifacts/plan`));
  expect(plan2.content).toContain("Add it.");
  expect((await read<{ ref: string }>(api(`/works/${work.id}/artifacts/test_log`))).ref).toBe("0");
});

test("a failing gate is retried with its output, then the work waits; retry and cancel", async () => {
  await api(`/works/${work.id}/go`, { method: "POST" });
  await until(() => started.length === 1, "planning");
  writeFileSync(noteFile(started[0]!), "plan");
  done(started[0]!);
  await until(() => started.length === 2, "development");
  writeFileSync(join(started[1]!.cwd, "feature.txt"), "x\n");
  done(started[1]!);
  await until(() => started.length === 3, "testing");
  // No test file: the gate fails.
  done(started[2]!);
  await until(() => daemon.db.jobs.ofWork(work.id).some((j) => j.type === "testing" && j.state === "waiting"), "a retry to be scheduled");
  daemon.db.sqlite.run("UPDATE timers SET fire_at = 0");
  await until(() => started.length === 4, "the testing retry");
  expect(started[3]!.prompt).toContain("The test command failed");
  done(started[3]!);
  await until(() => current().status === "waiting", "the work to wait");
  expect(current().waitingReason).toContain("Testing failed: The test command failed");
  expect(current().stages.find((s) => s.name === "testing")!.state).toBe("failed");

  expect((await api(`/works/${work.id}/retry`, { method: "POST" })).status).toBe(202);
  await until(() => started.length === 5 && current().status === "active", "the asked-for retry");
  expect((await api(`/works/${work.id}/cancel`, { method: "POST" })).status).toBe(202);
  await until(() => current().status === "cancelled", "cancel");
  expect(daemon.db.jobs.ofWork(work.id).find((j) => j.type === "testing")!.state).toBe("cancelled");
});

test("go needs a pending work and the settings it uses", async () => {
  await api(`/works/${work.id}/go`, { method: "POST" });
  expect((await api(`/works/${work.id}/go`, { method: "POST" })).status).toBe(409);
});
