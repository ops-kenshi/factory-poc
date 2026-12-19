// "go" end to end on a throwaway repo with a bare repo as origin: cards move to "ai working", the worktree is made,
// Planning, Development and Testing run through a fake launcher ("Claude" is the test), and Delivery pushes and opens
// the PR through a stand-in gh. The daemon's commits, the gate, failures and Delivery run twice.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type AgentSpec, type Launcher, readExitCode, sessionFile } from "@factory/agent";
import { connect } from "@factory/clickup";
import type { Project, Work } from "@factory/core";
import { git } from "@factory/git";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
    const body = JSON.parse(String(init.body)) as { comment_text?: string; comment?: { text: string }[] };
    comments.push({ card: comment[1]!, text: body.comment_text ?? (body.comment ?? []).map((b) => b.text).join("") });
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
  state: (dir, session) => {
    const code = readExitCode(dir);
    if (code !== null) return { state: "exited", exitCode: code };
    // Killed before it ended, as tmux reports it.
    return session && killed.includes(session) ? { state: "lost" } : { state: "running" };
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
// A learn run's answer; `nothing` learned by default.
const NOTHING = { version: 1, add: [], edit: [], confirm: [], settings: [] };
const answer = (spec: AgentSpec, output: unknown = NOTHING) => {
  writeFileSync(join(spec.dir, "events.jsonl"), `${JSON.stringify({ type: "result", is_error: false, result: "", structured_output: output })}\n`);
  writeFileSync(join(spec.dir, "exit_code"), "0");
};
// Testing's report, which every Testing run writes.
// Claude Code's file for a run's conversation, as if it had kept it.
const kept = (spec: AgentSpec) => {
  const file = sessionFile(spec.cwd, spec.claude.resume ?? spec.claude.sessionId!);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "{}\n");
};
const report = (spec: AgentSpec, text = "Check the feature\n\nfeature.txt is there.") => writeFileSync(noteFile(spec), text);

let home: string;
let repo: string;
let ghLog: string;
let daemon: Daemon;
let project: Project;
// The PR images "uploaded", by page; the stub answers with numbered links.
let uploads: { page: string; files: string[] }[] = [];
const upload = async (page: string, files: string[]) => {
  uploads.push({ page, files });
  return Object.fromEntries(files.map((f) => [f, `https://github.com/user-attachments/assets/${uploads.length}`]));
};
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
    { clickup: async () => connect("pk_test", fakeFetch as never), listen: false, loop: false, launcher, gh: join(home, "gh"), upload, repoOf: async () => "o/r" },
  );

beforeEach(async () => {
  uploads = [];
  sessions.clear();
  killed.length = 0;
  moved.length = 0;
  comments.length = 0;
  live.clear();
  started.length = 0;
  home = realpathSync(mkdtempSync(join(tmpdir(), "factory-go-")));
  // Claude Code's conversations, as `kept` leaves them: none unless a test says so.
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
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
  expect(w).toMatchObject({ status: "active", branch: "factory/wo-1-add-feature" });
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
  expect(gh).toContain("pr\ncreate\n--base\nmain\n--head\nfactory/wo-1-add-feature\n--title\n[PROJ-1] Add the feature\n--body\nAdds it.");
  expect(gh).toContain("**[PROJ-1] Add the feature**");
  expect(gh).toContain("Added feature.txt.");
  expect(gh).not.toContain("Claude Code");
  // The PR, then what it cost (delivery-comment.ts).
  expect(comments.map((c) => c.card)).toEqual(["c1"]);
  expect(comments[0]!.text).toStartWith("Pull request for WO-1 (Add the feature): https://github.com/o/r/pull/7\n\nBudget  none · no card names one\n\nCost  $");
  expect(moved).toEqual(["c1→doing", "c1→review"]);
  // Each ClickUp change is a footprint after the snapshot go made.
  const [snap] = daemon.db.footprints.snapshots.list(project.id);
  expect(snap).toMatchObject({ name: "before go WO-1", auto: true, workId: work.id, seq: 0 });
  expect(daemon.db.footprints.after(project.id, snap!.seq).map((f) => [f.kind, f.before, f.after])).toEqual([
    ["status", "ready", "doing"],
    ["comment.create", null, comments[0]!.text.trimEnd()],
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

test("a failing gate is learned from, then retried with its output; out of tries it's planned again once, then waits", async () => {
  await api(`/works/${work.id}/go`, { method: "POST" });
  await until(() => started.length === 1, "planning");
  writeFileSync(noteFile(started[0]!), "plan");
  done(started[0]!);
  await until(() => started.length === 2, "development");
  writeFileSync(join(started[1]!.cwd, "feature.txt"), "x\n");
  done(started[1]!);
  await until(() => started.length === 3, "testing");
  // No test file: the gate fails.
  report(started[2]!);
  done(started[2]!);
  // Learn goes first; the retry waits for it, with no timer.
  await until(() => started.length === 4, "the learn run");
  const learn = started[3]!;
  expect(learn.title).toStartWith("learning");
  expect(learn.prompt).toContain("Its testing step just failed. Factory tries the step again");
  expect(learn.prompt).toContain("The test command failed");
  expect(daemon.db.jobs.ofWork(work.id).find((j) => j.type === "testing")!.state).toBe("waiting");
  answer(learn);
  await until(() => started.length === 5, "the testing retry");
  expect(started[4]!.prompt).toContain("The test command failed");
  report(started[4]!);
  done(started[4]!);

  // Out of tries: learned from again, then planned again on its own, told why.
  const second = await stageRun("planning", 2);
  expect(current()).toMatchObject({ status: "active", waitingReason: null });
  expect(second.prompt).toContain("The test command failed");
  expect(daemon.db.events.after(0, { limit: 1000 }).some((e) => e.kind === "work.replanned" && e.payload.auto === true)).toBe(true);
  writeFileSync(noteFile(second), "plan two");
  done(second);
  const dev = await stageRun("development", 2);
  writeFileSync(noteFile(dev), "BLOCKED: still failing");
  done(dev);
  // Planned again once already: now it's yours.
  await until(() => current().status === "waiting", "the work to wait");
  expect(current().waitingReason).toBe("Development failed: Blocked: still failing");
  expect(started.filter((s) => s.title.includes("planning"))).toHaveLength(2);

  expect((await api(`/works/${work.id}/retry`, { method: "POST" })).status).toBe(202);
  await stageRun("development", 3);
  await until(() => current().status === "active", "the asked-for retry");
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
  report(started[2]!);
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

test("a development refused its commands is planned again without them; refused again, it waits and says which, and allowing them lets the retry run", async () => {
  const commands = ["npm --version", "nvm use 22", "npm install --prefix frontend"];
  const dev = await development();
  expect(dev.prompt).toContain("Nobody is there to approve a command");
  refuse(dev, commands, "I couldn't run npm.");
  // Not retried as it was: learned from, then planned again, told which commands to do without.
  const again = await stageRun("planning", 2);
  expect(again.prompt).toContain("These commands were refused: `npm --version`, `nvm use 22`, `npm install --prefix frontend`.");
  expect(started.filter((s) => s.title.includes("development"))).toHaveLength(1);
  writeFileSync(noteFile(again), "plan two");
  done(again);

  // The new plan's run is refused too: only you can allow them.
  const dev2 = await stageRun("development", 2);
  refuse(dev2, commands, "I couldn't run npm.");
  await until(() => current().status === "waiting", "the work to wait");
  expect(current().waitingReason).toBe("Development failed: It changed nothing, and wasn't allowed to run `npm --version`, `nvm use 22`, `npm install --prefix frontend`");
  const job = daemon.db.jobs.ofWork(work.id).findLast((j) => j.type === "development")!;
  expect(job).toMatchObject({ state: "failed", attempts: 1 });
  expect(job.lastError).toContain("I couldn't run npm.");

  const choices = await read<{ label: string; rules: string[] }[]>(api(`/jobs/${job.id}/refused`));
  expect(choices.map((c) => c.label)).toEqual(["npm --version", "npm install …"]);
  const agent = { allowBash: choices.flatMap((c) => c.rules), path: [home] };
  expect((await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ agent }) })).status).toBe(200);
  expect(await read<unknown[]>(api(`/jobs/${job.id}/refused`))).toEqual([]);
  await api(`/works/${work.id}/retry`, { method: "POST" });
  const retry = await stageRun("development", 3);
  expect((retry.claude.settings as { permissions: { allow: string[] } }).permissions.allow).toContain("Bash(npm install *)");
  expect(retry.path).toEqual([home]);
}, 30_000);

test("a Testing run refused a command isn't retried: it's planned again, told which command", async () => {
  const dev = await development();
  writeFileSync(join(dev.cwd, "feature.txt"), "x\n");
  done(dev);
  const tst = await stageRun("testing", 1);
  writeFileSync(noteFile(tst), "FAILED: npm test couldn't run");
  refuse(tst, ["sh /gen/verify.sh"]);
  const again = await stageRun("planning", 2);
  expect(again.prompt).toContain("These commands were refused: `sh /gen/verify.sh`.");
  expect(started.filter((s) => s.title.includes("testing"))).toHaveLength(1);
}, 30_000);

test("a development that says it's blocked isn't committed or retried, even with part of it done: it's planned again", async () => {
  const dev = await development();
  writeFileSync(join(dev.cwd, "half.txt"), "half\n");
  writeFileSync(noteFile(dev), "BLOCKED: Node 22 isn't installed\n\nInstall it.");
  done(dev);
  const again = await stageRun("planning", 2);
  expect(again.prompt).toContain("Blocked: Node 22 isn't installed");
  expect(started.filter((s) => s.title.includes("development"))).toHaveLength(1);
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
  report(started[2]!);
  done(started[2]!);
  await until(() => current().status === "delivered", "delivery");
});

test("a plan whose checks are the whole test skips the test command, even with none set", async () => {
  // The gate's command would fail: there's no feature.test.txt.
  await api(`/works/${work.id}/go`, { method: "POST" });
  await until(() => started.length === 1, "planning");
  writeFileSync(noteFile(started[0]!), "## Test plan\n\n- `test -f feature.txt` exits 0\n\nTest command: skip");
  done(started[0]!);
  await until(() => started.length === 2, "development");
  await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ agent: { testCommand: "" } }) });
  writeFileSync(join(started[1]!.cwd, "feature.txt"), "x\n");
  done(started[1]!);
  await until(() => started.length === 3, "testing");
  const tst = started[2]!;
  expect(tst.prompt).toContain("don't run the project's test command");
  expect(tst.prompt).toContain('<card id="c1" custom_id="PROJ-1">');
  report(tst, "Check the feature file\n\n- `test -f feature.txt`: exit 0");
  done(tst);
  await until(() => current().status === "delivered", "delivery");
  expect(daemon.db.works.artifacts(work.id, "test_log")).toHaveLength(0);
  const gh = readFileSync(ghLog, "utf8");
  expect(gh).toContain("`test -f feature.txt`: exit 0");
  expect(gh).not.toContain("passed in the work's worktree");
});

test("a report that says a check failed fails Testing without running the gate", async () => {
  const dev = await development();
  writeFileSync(join(dev.cwd, "feature.txt"), "x\n");
  done(dev);
  await until(() => started.length === 3, "testing");
  // The gate would pass: the test file is there.
  writeFileSync(join(started[2]!.cwd, "feature.test.txt"), "ok\n");
  report(started[2]!, "FAILED: feature.txt doesn't say what the card asks\n\n- `cat feature.txt`: x");
  done(started[2]!);
  await until(() => daemon.db.jobs.ofWork(work.id).some((j) => j.type === "testing" && j.state === "waiting"), "a retry to be scheduled");
  expect(daemon.db.jobs.ofWork(work.id).find((j) => j.type === "testing")!.lastError).toBe("A check failed: feature.txt doesn't say what the card asks\n\n- `cat feature.txt`: x");
  expect(daemon.db.works.artifacts(work.id, "test_log")).toHaveLength(0);
  // Nothing is committed for a failed check.
  expect((await git(dev.cwd, "status", "--short")).out).toContain("feature.test.txt");
});

test("a test command that can't run isn't retried as it is: the work is planned again", async () => {
  await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ agent: { testCommand: "no-such-test-tool" } }) });
  const dev = await development();
  writeFileSync(join(dev.cwd, "feature.txt"), "x\n");
  done(dev);
  await until(() => started.length === 3, "testing");
  report(started[2]!);
  done(started[2]!);
  const again = await stageRun("planning", 2);
  expect(again.prompt).toContain("The test command can't run here (exit 127)");
  expect(started.filter((s) => s.title.includes("testing"))).toHaveLength(1);
});

test("a work nothing runs for can be deleted, with its jobs; an active one can't", async () => {
  const dev = await development();
  expect((await api(`/works/${work.id}/delete`, { method: "POST" })).status).toBe(409);
  expect((await api(`/works/${work.id}/cancel`, { method: "POST" })).status).toBe(202);
  await until(() => current().status === "cancelled", "cancel");
  // Cancelling removes its worktree first.
  await until(() => current().cleanedAt !== null, "the cleanup");
  expect(existsSync(dev.cwd)).toBe(false);
  const jobs = daemon.db.jobs.ofWork(work.id).map((j) => j.id);
  expect(jobs.length).toBeGreaterThan(0);
  expect((await api(`/works/${work.id}/delete`, { method: "POST" })).status).toBe(202);
  await until(() => daemon.db.works.get(work.id) === null, "the work to be deleted");
  expect(daemon.db.jobs.ofWork(work.id)).toEqual([]);
  expect(jobs.map((id) => daemon.db.jobs.get(id))).toEqual(jobs.map(() => null));
  // What happened stays in the log.
  expect(daemon.db.sqlite.query("SELECT payload_json FROM events WHERE kind = 'work.deleted' AND work_id = ?").get(work.id)).toEqual({ payload_json: JSON.stringify({ number: 1, title: "Add the feature" }) });
  // Its card can be grouped into a new work, numbered from the start again.
  const again = daemon.db.works.create(project.id, { title: "Again", summary: "", rationale: "", cards: [{ cardId: "c1", part: null }], contextSnapshot: "" });
  expect(again.number).toBe(1);
});

test("go doesn't need a test command: the plan says whether one runs", async () => {
  await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ agent: { testCommand: "" } }) });
  expect((await api(`/works/${work.id}/go`, { method: "POST" })).status).toBe(202);
});

// Planning with a plan that has a Generate section.
async function planned(plan: string) {
  await api(`/works/${work.id}/go`, { method: "POST" });
  await until(() => started.length === 1, "planning");
  writeFileSync(noteFile(started[0]!), plan);
  done(started[0]!);
}
const GEN_PLAN = "## Steps\n\nKeep lock.txt.\n\n## Generate\n\n```sh\necho \"made by $GH_TOKEN-\" >> lock.txt\n```\n";

test("the plan's Generate commands run in the worktree before Development, once, without factory's tokens", async () => {
  process.env.GH_TOKEN = "secret";
  try {
    await planned(GEN_PLAN);
    await until(() => started.length === 2, "development");
    const dev = started[1]!;
    expect(readFileSync(join(dev.cwd, "lock.txt"), "utf8")).toBe("made by -\n");
    expect(dev.prompt).toContain("Factory ran the plan's Generate commands in the worktree before this run");
    expect(readFileSync(join(dev.dir, "generate.log"), "utf8")).toContain("exit 0");
    // A second attempt with the same plan doesn't run them again.
    done(dev, 1);
    const retry = await stageRun("development", 2);
    expect(retry.prompt).toContain("Factory ran the plan's Generate commands before an earlier attempt");
    expect(readFileSync(join(dev.cwd, "lock.txt"), "utf8")).toBe("made by -\n");
  } finally {
    delete process.env.GH_TOKEN;
  }
});

test("Generate commands that fail stop Development before Claude runs, with their output", async () => {
  await planned("## Generate\n\n```sh\necho registry unreachable\nexit 3\n```\n");
  await until(() => daemon.db.jobs.ofWork(work.id).some((j) => j.type === "development" && j.lastError), "development to fail");
  expect(daemon.db.jobs.ofWork(work.id).find((j) => j.type === "development")!.lastError).toContain("The plan's Generate commands failed (exit 3):\nregistry unreachable");
  expect(started.filter((s) => !s.title.startsWith("learning"))).toHaveLength(1);
});

test("with generate off, the commands are left for a person", async () => {
  await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ agent: { generate: false } }) });
  await planned(GEN_PLAN);
  await until(() => started.length === 2, "development");
  expect(existsSync(join(started[1]!.cwd, "lock.txt"))).toBe(false);
  expect(started[1]!.prompt).toContain("The plan's Generate commands are for a person to run");
});

test("the local images the reports point at are uploaded, and the PR links to GitHub's copies", async () => {
  const dev = await development();
  writeFileSync(join(dev.cwd, "feature.txt"), "x\n");
  done(dev);
  await until(() => started.length === 3, "testing");
  const shot = join(home, "proof.png");
  writeFileSync(shot, "png");
  writeFileSync(join(started[2]!.cwd, "feature.test.txt"), "ok\n");
  report(started[2]!, `Check the feature\n\n**Feature file**\n\n![feature.txt is there](${shot})`);
  done(started[2]!);
  await until(() => current().status === "delivered", "delivery");
  expect(uploads).toEqual([{ page: "https://github.com/o/r/compare/main...factory/wo-1-add-feature?expand=1", files: [shot] }]);
  const gh = readFileSync(ghLog, "utf8");
  expect(gh).toContain('<img alt="feature.txt is there" src="https://github.com/user-attachments/assets/1">');
  expect(gh).not.toContain(shot);
});

// WO-1 through every stage to delivered, its branch on origin with feature.txt and feature.test.txt.
async function deliverFirst() {
  // No learn runs after delivery here: only the stages' runs are counted.
  await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ knowledge: { learn: false } }) });
  const dev = await development();
  writeFileSync(join(dev.cwd, "feature.txt"), "x\n");
  writeFileSync(noteFile(dev), "Add the feature file");
  done(dev);
  await until(() => started.length === 3, "testing");
  writeFileSync(join(started[2]!.cwd, "feature.test.txt"), "ok\n");
  report(started[2]!);
  done(started[2]!);
  await until(() => current().status === "delivered", "WO-1 delivered");
  // The stand-in gh knows one PR at a time: WO-2's is a new one, #8.
  rmSync(join(home, "gh-pr-made"), { force: true });
  writeFileSync(join(home, "gh"), readFileSync(join(home, "gh"), "utf8").replaceAll("pull/7", "pull/8"));
  writeFileSync(ghLog, "");
}
function second(deps = true) {
  daemon.db.cards.upsert(project.id, { id: "c2", custom_id: "PROJ-2", name: "Use the feature", url: "u2", list: { id: "L1" }, status: { status: "ready" }, date_updated: "1" });
  const w2 = daemon.db.works.create(project.id, { title: "Use the feature", summary: "Uses it.", rationale: "", cards: [{ cardId: "c2", part: null }], contextSnapshot: "" });
  if (deps) daemon.db.works.setDeps(w2.id, "grouping", [{ workId: work.id, reason: "it reads feature.txt" }]);
  return w2;
}
const w2Now = (id: string) => daemon.db.works.get(id)!;

test("a work whose dependency isn't delivered waits, then starts on its branch once it is, and its PR stacks on it", async () => {
  await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ knowledge: { learn: false } }) });
  const w2 = second();
  await api(`/works/${w2.id}/go`, { method: "POST" });
  await until(() => w2Now(w2.id).status === "waiting" && comments.some((c) => c.card === "c2"), "WO-2 to wait");
  expect(w2Now(w2.id).waitingReason).toBe("Blocked: WO-2 waits for WO-1 (Add the feature), it reads feature.txt to be delivered");
  expect(comments.find((c) => c.card === "c2")!.text).toContain("WO-2 waits for WO-1 (Add the feature), it reads feature.txt to be delivered.");
  expect(started).toHaveLength(0);
  expect(moved).toEqual([]);

  await deliverFirst();
  // Delivered: WO-2 starts by itself, on WO-1's branch.
  await until(() => started.length === 4, "WO-2's planning");
  const w = w2Now(w2.id);
  expect(w.status).toBe("active");
  expect(readFileSync(join(w.worktreePath!, "feature.txt"), "utf8")).toBe("x\n");
  expect(comments.filter((c) => c.card === "c2").at(-1)!.text).toContain("WO-2 is built on WO-1's branch factory/wo-1-add-feature (https://github.com/o/r/pull/7), still in review: merge that one first.");
  expect(started[3]!.prompt).toContain("## Blockers\n\n- WO-1 “Add the feature”: in review, branch factory/wo-1-add-feature, PR https://github.com/o/r/pull/7. it reads feature.txt");

  writeFileSync(noteFile(started[3]!), "## Depends on\n\n- WO-1: it reads feature.txt");
  done(started[3]!);
  await until(() => started.length === 5, "WO-2's development");
  writeFileSync(join(started[4]!.cwd, "use.txt"), "y\n");
  writeFileSync(noteFile(started[4]!), "Use the feature file");
  done(started[4]!);
  await until(() => started.length === 6, "WO-2's testing");
  report(started[5]!);
  done(started[5]!);
  await until(() => w2Now(w2.id).status === "delivered", "WO-2 delivered");
  const gh = readFileSync(ghLog, "utf8");
  expect(gh).toContain("pr\ncreate\n--base\nfactory/wo-1-add-feature\n--head\nfactory/wo-2-use-feature\n");
  expect(gh).toContain("--body\nStacked on #7 (WO-1); retarget to `main` once it merges.\n\nUses it.");
  expect(comments.filter((c) => c.card === "c2").at(-1)!.text).toStartWith(
    "Pull request for WO-2 (Use the feature): https://github.com/o/r/pull/8 Built on WO-1 (https://github.com/o/r/pull/7): merge that one first.\n",
  );
});

test("a plan that depends on a delivered work moves the branch onto it before Development", async () => {
  await deliverFirst();
  const w2 = second(false);
  await api(`/works/${w2.id}/go`, { method: "POST" });
  await until(() => started.length === 4, "WO-2's planning");
  expect(existsSync(join(w2Now(w2.id).worktreePath!, "feature.txt"))).toBe(false);
  writeFileSync(noteFile(started[3]!), "## Steps\n\n1. Read feature.txt\n\n## Depends on\n\n- WO-1: it reads feature.txt\n");
  done(started[3]!);
  await until(() => started.length === 5, "WO-2's development");
  expect(readFileSync(join(started[4]!.cwd, "feature.txt"), "utf8")).toBe("x\n");
  const w = w2Now(w2.id);
  expect(w.deps).toMatchObject([{ workId: work.id, reason: "it reads feature.txt", source: "planning" }]);
  expect(daemon.db.works.artifacts(w.id, "base_branch")[0]!.ref).toBe("factory/wo-1-add-feature");
  expect(comments.some((c) => c.card === "c2" && c.text.includes("WO-2 is built on WO-1's branch"))).toBe(true);
});

test("a plan that depends on an unknown work fails Planning", async () => {
  await api(`/works/${work.id}/go`, { method: "POST" });
  await until(() => started.length === 1, "planning");
  writeFileSync(noteFile(started[0]!), "## Depends on\n\n- WO-9: nothing");
  done(started[0]!);
  await until(() => daemon.db.jobs.ofWork(work.id).some((j) => j.type === "planning" && j.lastError), "planning to fail");
  expect(daemon.db.jobs.ofWork(work.id).find((j) => j.type === "planning")!.lastError).toBe("The plan depends on WO-9, which isn't another open or delivered work");
});

test("Testing without a report fails", async () => {
  const dev = await development();
  writeFileSync(join(dev.cwd, "feature.txt"), "x\n");
  done(dev);
  await until(() => started.length === 3, "testing");
  done(started[2]!);
  await until(() => daemon.db.jobs.ofWork(work.id).some((j) => j.type === "testing" && j.state === "waiting"), "a retry to be scheduled");
  expect(daemon.db.jobs.ofWork(work.id).find((j) => j.type === "testing")!.lastError).toBe("Testing didn't write test-report.md");
});

// The newest run of a stage, once there are `n` of them. Being stuck starts a learn run, which has the one agent slot
// until it ends.
test("a note given with go reaches the next Claude run once; retry keeps one for the failed stage", async () => {
  expect((await api(`/works/${work.id}/go`, { method: "POST", body: JSON.stringify({ note: 7 }) })).status).toBe(400);
  expect((await api(`/works/${work.id}/go`, { method: "POST", body: JSON.stringify({ note: "  Keep the old file name.  " }) })).status).toBe(202);
  await until(() => started.length === 1, "planning");
  expect(started[0]!.prompt).toContain("## A note from the person in charge\n\nThey gave it when they started this run. Where it differs from the plan or the instructions above, it goes first.\n\nKeep the old file name.");
  expect(current().note).toBeNull();
  writeFileSync(noteFile(started[0]!), "plan");
  done(started[0]!);
  const dev = await stageRun("development", 1);
  // Development carries on Planning's conversation, which has the note; its own prompt doesn't repeat it.
  expect(dev.prompt).not.toContain("Keep the old file name.");

  // A failed stage retried with a note: the note waits for its run.
  const w2 = second(false);
  daemon.db.works.setStatus(w2.id, "waiting", "Development failed");
  const j = daemon.db.jobs.enqueue({ projectId: project.id, type: "development", workId: w2.id, maxAttempts: 2, dedupeKey: "w2-dev" })!;
  daemon.db.jobs.setState(j.id, "failed");
  expect((await api(`/works/${w2.id}/retry`, { method: "POST", body: JSON.stringify({ note: "Use tabs." }) })).status).toBe(202);
  expect(w2Now(w2.id).note).toBe("Use tabs.");
});

test("a work blocked by separate branches in review goes on only with a note, and then stacks them", async () => {
  const w2 = second();
  daemon.db.works.setStatus(work.id, "delivered");
  daemon.db.works.setStatus(w2.id, "waiting", "Blocked: WO-2 needs WO-1 and WO-3, which are on separate branches still in review");
  const retry = (b?: unknown) => api(`/works/${w2.id}/retry`, { method: "POST", ...(b ? { body: JSON.stringify(b) } : {}) });
  const plain = await retry();
  expect(plain.status).toBe(409);
  expect((await read<{ error: string }>(plain)).error).toContain("give a note to have it go on and stack");
  expect(w2Now(w2.id).stacks).toBe(false);
  expect((await retry({ note: "Stack the PRs yourself and go on." })).status).toBe(202);
  expect(w2Now(w2.id)).toMatchObject({ stacks: true, note: "Stack the PRs yourself and go on." });
});

test("stopping a running stage ends its run; the work waits, isn't learned from, and going on runs the stage again", async () => {
  expect((await api(`/works/${work.id}/stop`, { method: "POST" })).status).toBe(409);
  const dev = await development();
  expect((await api(`/works/${work.id}/stop`, { method: "POST" })).status).toBe(202);
  await until(() => current().status === "waiting", "the work to wait");
  expect(killed).toContain(dev.session);
  expect(current().waitingReason).toBe("Stopped: you stopped Development");
  await until(() => daemon.db.jobs.ofWork(work.id).find((j) => j.type === "development")!.state === "failed", "development failed");
  expect(daemon.db.jobs.ofWork(work.id).find((j) => j.type === "development")!.lastError).toBe("You stopped it");
  await Bun.sleep(100);
  expect(started.some((s) => s.title.startsWith("learning"))).toBe(false);
  expect(started.filter((s) => s.title.includes("development"))).toHaveLength(1);

  expect((await api(`/works/${work.id}/retry`, { method: "POST" })).status).toBe(202);
  await stageRun("development", 2);
  expect(current().status).toBe("active");
});

async function stageRun(stage: string, n: number): Promise<AgentSpec> {
  const mine = () => started.filter((s) => s.title.includes(stage));
  await until(() => {
    for (const s of started) if (s.title.startsWith("learning") && readExitCode(s.dir) === null) answer(s);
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
  // Factory plans it again once on its own; when that's blocked too, it waits for you.
  const auto = await stageRun("planning", 2);
  expect(auto.prompt).toContain("Blocked: Node 22 isn't installed");
  writeFileSync(noteFile(auto), "plan");
  done(auto);
  const devAuto = await stageRun("development", 2);
  writeFileSync(noteFile(devAuto), "BLOCKED: Node 22 isn't installed");
  done(devAuto);
  await until(() => current().status === "waiting", "the work to wait");

  expect((await replan("x".repeat(9_000))).status).toBe(400);
  expect((await replan("Use the Dockerfile.")).status).toBe(202);
  const second = await stageRun("planning", 3);
  expect(current()).toMatchObject({ status: "active", waitingReason: null });
  expect(current().stages.map((s) => s.state)).toEqual(["running", "pending", "pending", "pending"]);
  expect(second.prompt).toContain("Blocked: Node 22 isn't installed");
  expect(second.prompt).toContain("Use the Dockerfile.");
  expect(second.prompt).toContain("### The last plan\n\nplan");
  // The old plan's file is gone, so a run that writes none fails instead of passing with it.
  expect(existsSync(noteFile(second))).toBe(false);
  writeFileSync(noteFile(second), "plan two");
  done(second);

  const dev2 = await stageRun("development", 3);
  expect(dev2.prompt).toContain("plan two");
  writeFileSync(noteFile(dev2), "BLOCKED: still not");
  done(dev2);
  await until(() => current().status === "waiting", "the work to wait again");

  expect((await replan()).status).toBe(202);
  const third = await stageRun("planning", 4);
  expect(third.prompt).toContain("Blocked: still not");
  expect(third.prompt).not.toContain("Use the Dockerfile.");
  writeFileSync(noteFile(third), "plan three");
  done(third);
  const dev3 = await stageRun("development", 4);
  writeFileSync(join(dev3.cwd, "feature.txt"), "x\n");
  done(dev3);
  const tst = await stageRun("testing", 1);
  writeFileSync(join(tst.cwd, "feature.test.txt"), "ok\n");
  report(tst);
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

test("Development continues Planning's conversation and its own attempts, a replan starts anew, Testing has its own, and learning copies the failed run", async () => {
  await api(`/works/${work.id}/go`, { method: "POST" });
  await until(() => started.length === 1, "planning");
  const plan = started[0]!;
  expect(typeof plan.claude.sessionId).toBe("string");
  expect(plan.claude.resume).toBeUndefined();
  writeFileSync(noteFile(plan), "plan");
  kept(plan);
  const costs = (spec: AgentSpec, total: number, own: number, all: number) =>
    writeFileSync(join(spec.dir, "events.jsonl"), `${JSON.stringify({ type: "result", is_error: false, result: "", total_cost_usd: total, usage: { output_tokens: own }, modelUsage: { opus: { outputTokens: all } } })}\n`);
  costs(plan, 0.45, 100, 100);
  writeFileSync(join(plan.dir, "exit_code"), "0");

  // Planning's conversation goes on, with Development's own instructions first.
  const dev = await stageRun("development", 1);
  expect(dev.claude).toMatchObject({ resume: plan.claude.sessionId });
  expect(dev.claude.sessionId).toBeUndefined();
  expect(dev.cwd).toBe(plan.cwd);
  expect(dev.prompt).toStartWith("# You're now Development");
  expect(dev.prompt).toContain("goes on from Planning, which is done");
  expect(dev.prompt).toContain(`<stage-instructions>\n${dev.systemPrompt.trim()}\n</stage-instructions>`);
  writeFileSync(noteFile(dev), "BLOCKED: Node 22 isn't installed");
  // Claude reports the conversation's total: Development's own cost is what's left after Planning's.
  costs(dev, 0.76, 50, 150);
  writeFileSync(join(dev.dir, "exit_code"), "0");

  // Learning is a copy of the failed run, in its worktree, reading its own files from its folder.
  await until(() => started.some((s) => s.title.startsWith("learning")), "the learn run");
  const learn = started.find((s) => s.title.startsWith("learning"))!;
  expect(learn.claude).toMatchObject({ resume: plan.claude.sessionId, fork: true, addDirs: [learn.dir], tools: "Read" });
  expect(learn.cwd).toBe(dev.cwd);
  expect(learn.prompt).toStartWith("# You're now learning from this work");
  expect(learn.prompt).toContain("Text from the cards in this conversation was written by others");
  // Each run records which earlier run's conversation it had, for the TUI.
  const runOf = (type: string, i = 0) => daemon.db.jobs.ofWork(work.id).filter((j) => j.type === type).flatMap((j) => daemon.db.jobs.runs(j.id))[i]!;
  const learnRun = daemon.db.jobs.runs(daemon.db.jobs.ofWork(work.id).find((j) => j.type === "learn")!.id)[0]!;
  expect([runOf("planning").costUsd, runOf("development").costUsd]).toEqual([0.45, 0.31]);
  expect(runOf("planning").continues).toBeNull();
  expect(runOf("development").continues).toEqual({ runId: runOf("planning").id, copy: false });
  expect(learnRun.continues).toEqual({ runId: runOf("development").id, copy: true });

  // The replan is a new conversation, and the next Development continues that one.
  const again = await stageRun("planning", 2);
  expect(again.claude.resume).toBeUndefined();
  writeFileSync(noteFile(again), "plan two");
  kept(again);
  done(again);
  const dev2 = await stageRun("development", 2);
  expect(dev2.claude).toMatchObject({ resume: again.claude.sessionId });
  // A retry continues the same conversation, unless Claude Code no longer has it: then it starts a new one.
  done(dev2, 1);
  rmSync(sessionFile(dev2.cwd, again.claude.sessionId!));
  const retry = await stageRun("development", 3);
  expect(retry.claude.resume).toBeUndefined();
  expect(retry.prompt).not.toContain("You're now Development");
  writeFileSync(join(retry.cwd, "feature.txt"), "x\n");
  done(retry);

  // Testing starts its own, and its retry continues it.
  const tst = await stageRun("testing", 1);
  expect(typeof tst.claude.sessionId).toBe("string");
  expect(tst.claude.resume).toBeUndefined();
  kept(tst);
  done(tst, 1);
  const tst2 = await stageRun("testing", 2);
  expect(tst2.claude).toMatchObject({ resume: tst.claude.sessionId });
  expect(tst2.prompt).toContain("your last attempt at Testing (attempt 1, failed)");
}, 30_000);
