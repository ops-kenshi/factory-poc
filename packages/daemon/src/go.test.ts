// "go" end to end on a throwaway repo with a bare repo as origin: cards move to "ai working", the worktree is made,
// Planning, Development and Testing run through a fake launcher ("Claude" is the test), and Delivery pushes and opens
// the PR through a stand-in gh. The daemon's commits, the gate, failures and Delivery run twice.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type AgentSpec, type Launcher, readExitCode } from "@factory/agent";
import { connect } from "@factory/clickup";
import type { Project, Work } from "@factory/core";
import { git } from "@factory/git";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon.ts";

const moved: string[] = [];
const comments: { card: string; text: string }[] = [];
// Each card's status in the fake ClickUp; cards start in "ready".
const live = new Map<string, string>();
const fakeFetch = async (url: string, init?: RequestInit) => {
  const u = new URL(url);
  if (init?.method === "PUT") {
    const card = u.pathname.split("/").at(-1)!;
    const status = JSON.parse(String(init.body)).status;
    live.set(card, status);
    moved.push(`${card}→${status}`);
    return Response.json({});
  }
  const task = u.pathname.match(/\/task\/(\w+)$/);
  if (task) return Response.json({ id: task[1], status: { status: live.get(task[1]!) ?? "ready" } });
  const comment = u.pathname.match(/\/task\/(\w+)\/comment$/);
  if (comment && init?.method === "POST") {
    comments.push({ card: comment[1]!, text: JSON.parse(String(init.body)).comment_text });
    return Response.json({ id: comments.length });
  }
  if (comment) {
    const mine = comments.filter((c) => c.card === comment[1]).map((c, i) => ({ id: String(i), comment_text: c.text, date: "1" }));
    return Response.json({ comments: mine });
  }
  if (u.pathname.endsWith("/folder/F1/list")) return Response.json({ lists: [] });
  return new Response("not found", { status: 404 });
};

const started: AgentSpec[] = [];
// tmux sessions the fake launcher has open, and the ones it was asked to close.
const sessions = new Set<string>();
const killed: string[] = [];
const launcher: Launcher = {
  async start(spec) {
    mkdirSync(spec.dir, { recursive: true });
    started.push(spec);
    sessions.add(spec.session);
    return { tmuxSession: spec.session };
  },
  state: (dir) => {
    const code = readExitCode(dir);
    return code === null ? { state: "running" } : { state: "exited", exitCode: code };
  },
  kill: (s) => {
    killed.push(s);
    sessions.delete(s);
  },
  sessions: () => [...sessions],
};
const done = (spec: AgentSpec, exitCode = 0) => {
  writeFileSync(join(spec.dir, "events.jsonl"), `${JSON.stringify({ type: "result", is_error: false, result: "" })}\n`);
  writeFileSync(join(spec.dir, "exit_code"), String(exitCode));
};
// The file a stage was told to write.
const noteFile = (spec: AgentSpec) => spec.prompt.match(/Write the \w+ to: (.+)/)![1]!.trim();

let home: string;
let repo: string;
let ghLog: string;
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

// The daemon on `home`, as `factory start` would run it (without the port and the timer loop).
const boot = () =>
  startDaemon(
    { home: join(home, "state"), port: 0, tokenSource: "cards-keychain", syncOverlapMs: 0 },
    { clickup: async () => connect("pk_test", fakeFetch as never), listen: false, loop: false, launcher, gh: join(home, "gh") },
  );

beforeEach(async () => {
  sessions.clear();
  killed.length = 0;
  moved.length = 0;
  comments.length = 0;
  live.clear();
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
  await git(home, "init", "-q", "--bare", "-b", "main", join(home, "origin.git"));
  await git(repo, "remote", "add", "origin", join(home, "origin.git"));
  await git(repo, "push", "-q", "origin", "main");

  // A stand-in gh: no PR until one is created; each call's arguments are logged, one per line.
  ghLog = join(home, "gh.log");
  const gh = join(home, "gh");
  const made = join(home, "gh-pr-made");
  writeFileSync(
    gh,
    `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done >> '${ghLog}'; echo --- >> '${ghLog}'
case "$1 $2" in
  "pr view") [ -f '${made}' ] && { echo "OPEN https://github.com/o/r/pull/7"; exit 0; }; echo "no pull requests found" >&2; exit 1 ;;
  "pr create") touch '${made}'; echo "https://github.com/o/r/pull/7" ;;
esac
`,
  );
  chmodSync(gh, 0o755);

  daemon = boot();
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

test("go runs the stages in order, commits as the daemon, gates on the tests, and delivers", async () => {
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
  await until(() => current().status === "delivered", "the work to be delivered");

  const end = current();
  expect(end.stages.map((s) => s.state)).toEqual(["passed", "passed", "passed", "passed"]);
  expect(end.prUrl).toBe("https://github.com/o/r/pull/7");
  // The branch is on origin, with the daemon's two commits.
  expect((await git(join(home, "origin.git"), "rev-parse", end.branch!)).out).toBe((await git(end.worktreePath!, "rev-parse", "HEAD")).out);
  const gh = readFileSync(ghLog, "utf8");
  expect(gh).toContain("pr\ncreate\n--base\nmain\n--head\nfactory/wo-1-add-the-feature\n--title\n[PROJ-1] Add the feature\n--body\nAdds it.");
  expect(gh).toContain("**[PROJ-1] Add the feature**");
  expect(gh).toContain("Added feature.txt.");
  expect(gh).not.toContain("Claude Code");
  expect(comments).toEqual([{ card: "c1", text: "Pull request for WO-1 (Add the feature): https://github.com/o/r/pull/7" }]);
  expect(moved).toEqual(["c1→doing", "c1→review"]);
  // Each ClickUp change is a footprint after the snapshot go made.
  const [snap] = daemon.db.footprints.snapshots.list(project.id);
  expect(snap).toMatchObject({ name: "before go WO-1", auto: true, workId: work.id, seq: 0 });
  expect(daemon.db.footprints.after(project.id, snap!.seq).map((f) => [f.kind, f.before, f.after])).toEqual([
    ["status", "ready", "doing"],
    ["comment.create", null, "Pull request for WO-1 (Add the feature): https://github.com/o/r/pull/7"],
    ["status", "doing", "review"],
  ]);
  const log = await git(end.worktreePath!, "log", "--format=%s", "main..HEAD");
  expect(log.out.split("\n")).toEqual([":white_check_mark: [PROJ-1] Cover the feature file", ":sparkles: [PROJ-1] Add the feature file"]);
  const files = await git(end.worktreePath!, "ls-tree", "-r", "--name-only", "HEAD");
  expect(files.out.split("\n")).not.toContain(".env");
  const plan2 = await read<{ content: string }>(api(`/works/${work.id}/artifacts/plan`));
  expect(plan2.content).toContain("Add it.");
  expect((await read<{ ref: string }>(api(`/works/${work.id}/artifacts/test_log`))).ref).toBe("0");

  // Delivery again (a retry after a later step failed): the PR is reused and the card isn't commented twice.
  const delivery = daemon.db.jobs.ofWork(work.id).find((j) => j.type === "delivery")!;
  daemon.db.jobs.setState(delivery.id, "failed");
  daemon.db.works.setStatus(work.id, "waiting");
  await api(`/works/${work.id}/retry`, { method: "POST" });
  await until(() => current().status === "delivered", "the second delivery");
  expect(readFileSync(ghLog, "utf8").match(/^create$/gm)).toHaveLength(1);
  expect(comments).toHaveLength(1);
  expect(daemon.db.works.artifacts(work.id, "pr")).toHaveLength(1);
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

test("a split card moves to ready for human only when its other work is delivered too", async () => {
  daemon.db.works.create(project.id, { title: "The other part", summary: "", rationale: "", cards: [{ cardId: "c1", part: "the rest" }], contextSnapshot: "" });
  await api(`/works/${work.id}/go`, { method: "POST" });
  await until(() => started.length === 1, "planning");
  writeFileSync(noteFile(started[0]!), "plan");
  done(started[0]!);
  await until(() => started.length === 2, "development");
  writeFileSync(join(started[1]!.cwd, "feature.txt"), "x\n");
  done(started[1]!);
  await until(() => started.length === 3, "testing");
  writeFileSync(join(started[2]!.cwd, "feature.test.txt"), "ok\n");
  done(started[2]!);
  await until(() => current().status === "delivered", "delivery");
  expect(comments).toHaveLength(1);
  expect(moved).toEqual(["c1→doing"]);
});

test("a daemon restarted mid-stage finishes the run it left, and closes finished sessions later", async () => {
  await api(`/works/${work.id}/go`, { method: "POST" });
  await until(() => started.length === 1, "planning");
  const plan = started[0]!;
  daemon.stop();
  // Planning finishes while the daemon is down.
  writeFileSync(noteFile(plan), "plan");
  done(plan);
  daemon = boot();
  await until(() => started.length === 2, "development after the restart");
  expect(daemon.db.works.artifacts(work.id, "plan")[0]?.content).toBe("plan");

  // Planning's session stays open for a while (remain-on-exit), so it can still be read; then it's closed.
  // A session no run of this db knows is left alone.
  sessions.add("someone-else");
  const finishedAt = daemon.db.jobs.runBySession(plan.session)!.finishedAt!;
  daemon.runner.closeFinished(finishedAt + 60_000);
  expect(killed).toEqual([]);
  daemon.runner.closeFinished(finishedAt + 11 * 60_000);
  expect(killed).toEqual([plan.session]);
  expect(sessions.has(started[1]!.session)).toBe(true);
});

// Development, after a planning that went fine.
async function development() {
  await api(`/works/${work.id}/go`, { method: "POST" });
  await until(() => started.length === 1, "planning");
  writeFileSync(noteFile(started[0]!), "plan");
  done(started[0]!);
  await until(() => started.length === 2, "development");
  return started[1]!;
}
const refuse = (spec: AgentSpec, commands: string[], result = "") => {
  const permission_denials = commands.map((command) => ({ tool_name: "Bash", tool_input: { command } }));
  writeFileSync(join(spec.dir, "events.jsonl"), `${JSON.stringify({ type: "result", is_error: false, result, permission_denials })}\n`);
  writeFileSync(join(spec.dir, "exit_code"), "0");
};

test("a development that wasn't allowed its commands waits at once and says which; allowing them lets the retry run", async () => {
  const dev = await development();
  expect(dev.prompt).toContain("Nobody is there to approve a command");
  refuse(dev, ["npm --version", "nvm use 22", "npm install --prefix frontend"], "I couldn't run npm.");
  await until(() => current().status === "waiting", "the work to wait");
  expect(current().waitingReason).toBe("Development failed: It changed nothing, and wasn't allowed to run `npm --version`, `nvm use 22`, `npm install --prefix frontend`");
  const job = daemon.db.jobs.ofWork(work.id).find((j) => j.type === "development")!;
  expect(job).toMatchObject({ state: "failed", attempts: 1 });
  expect(job.lastError).toContain("I couldn't run npm.");

  const choices = await read<{ label: string; rules: string[] }[]>(api(`/jobs/${job.id}/refused`));
  expect(choices.map((c) => c.label)).toEqual(["npm --version", "npm install …"]);
  const agent = { allowBash: choices.flatMap((c) => c.rules), path: [home] };
  expect((await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ agent }) })).status).toBe(200);
  expect(await read<unknown[]>(api(`/jobs/${job.id}/refused`))).toEqual([]);
  await api(`/works/${work.id}/retry`, { method: "POST" });
  // Being stuck also started a learn run, which has the one agent slot until it ends.
  await until(() => started.length === 3, "the learn run");
  expect(started[2]!.title).toStartWith("learning");
  done(started[2]!);
  await until(() => started.filter((s) => s.title.includes("development")).length === 2, "the retry");
  const again = started.findLast((s) => s.title.includes("development"))!;
  expect((again.claude.settings as { permissions: { allow: string[] } }).permissions.allow).toContain("Bash(npm install *)");
  expect(again.path).toEqual([home]);
});

test("a development that says it's blocked isn't committed or retried, even with part of it done", async () => {
  const dev = await development();
  writeFileSync(join(dev.cwd, "half.txt"), "half\n");
  writeFileSync(noteFile(dev), "BLOCKED: Node 22 isn't installed\n\nInstall it.");
  done(dev);
  await until(() => current().status === "waiting", "the work to wait");
  expect(current().waitingReason).toBe("Development failed: Blocked: Node 22 isn't installed");
  expect((await git(dev.cwd, "log", "--format=%s", "main..HEAD")).out).toBe("");
  expect(existsSync(join(dev.cwd, "half.txt"))).toBe(true);
  expect(existsSync(noteFile(dev))).toBe(true);
});

test("the test command finds the project's tools first", async () => {
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "my-tests"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "my-tests"), 0o755);
  await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ agent: { testCommand: "my-tests", path: [bin] } }) });
  const dev = await development();
  writeFileSync(join(dev.cwd, "feature.txt"), "x\n");
  done(dev);
  await until(() => started.length === 3, "testing");
  done(started[2]!);
  await until(() => current().status === "delivered", "delivery");
});

// The newest run of a stage, once there are `n` of them. Being stuck starts a learn run, which has the one agent slot
// until it ends.
async function stageRun(stage: string, n: number): Promise<AgentSpec> {
  const mine = () => started.filter((s) => s.title.includes(stage));
  await until(() => {
    for (const s of started) if (s.title.startsWith("learning") && readExitCode(s.dir) === null) done(s);
    return mine().length === n;
  }, `${stage} run ${n}`);
  return mine().at(-1)!;
}

test("a stuck work is planned again with what went wrong and your note, as often as needed, then delivered", async () => {
  const replan = (note?: string) => api(`/works/${work.id}/replan`, { method: "POST", body: JSON.stringify(note === undefined ? {} : { note }) });
  expect((await replan()).status).toBe(409);
  const dev = await development();
  expect((await replan()).status).toBe(409);
  writeFileSync(noteFile(dev), "BLOCKED: Node 22 isn't installed");
  done(dev);
  await until(() => current().status === "waiting", "the work to wait");

  expect((await replan("x".repeat(9_000))).status).toBe(400);
  expect((await replan("Use the Dockerfile.")).status).toBe(202);
  const second = await stageRun("planning", 2);
  expect(current()).toMatchObject({ status: "active", waitingReason: null });
  expect(current().stages.map((s) => s.state)).toEqual(["running", "pending", "pending", "pending"]);
  expect(second.prompt).toContain("Blocked: Node 22 isn't installed");
  expect(second.prompt).toContain("Use the Dockerfile.");
  expect(second.prompt).toContain("### The last plan\n\nplan");
  // The old plan's file is gone, so a run that writes none fails instead of passing with it.
  expect(existsSync(noteFile(second))).toBe(false);
  writeFileSync(noteFile(second), "plan two");
  done(second);

  const dev2 = await stageRun("development", 2);
  expect(dev2.prompt).toContain("plan two");
  writeFileSync(noteFile(dev2), "BLOCKED: still not");
  done(dev2);
  await until(() => current().status === "waiting", "the work to wait again");

  expect((await replan()).status).toBe(202);
  const third = await stageRun("planning", 3);
  expect(third.prompt).toContain("Blocked: still not");
  expect(third.prompt).not.toContain("Use the Dockerfile.");
  writeFileSync(noteFile(third), "plan three");
  done(third);
  const dev3 = await stageRun("development", 3);
  writeFileSync(join(dev3.cwd, "feature.txt"), "x\n");
  done(dev3);
  const tst = await stageRun("testing", 1);
  writeFileSync(join(tst.cwd, "feature.test.txt"), "ok\n");
  done(tst);
  await until(() => current().status === "delivered", "delivery");
});

test("a run can't control factory or read the daemon's secret, whatever the project allows", async () => {
  await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ agent: { allowBash: ["Bash(*)"] } }) });
  const dev = await development();
  for (const spec of [started[0]!, dev]) {
    const { deny } = (spec.claude.settings as { permissions: { deny: string[] } }).permissions;
    expect(deny).toContain("Bash(factory *)");
    expect(deny).toContain(`Read(/${join(home, "state", "daemon.token")})`);
  }
});
