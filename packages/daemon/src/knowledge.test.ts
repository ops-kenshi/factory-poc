// The knowledge store end to end: a delivered work is learned from, what was learned reaches later runs (scripts and
// settings only once approved), a prune archives, and a restore brings it back.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type AgentSpec, type Launcher, readExitCode } from "@factory/agent";
import type { KnowledgeChange, KnowledgeEntry, KnowledgeList, Project, RunLearned, Settings } from "@factory/core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon.ts";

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
const bash = (id: string, command: string, failed: boolean) => [
  { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: failed }] } },
];
const end = (dir: string, output: unknown, events: unknown[] = []) => {
  writeFileSync(join(dir, "events.jsonl"), [...events, { type: "result", is_error: false, result: "", structured_output: output }].map((e) => JSON.stringify(e)).join("\n"));
  writeFileSync(join(dir, "exit_code"), "0");
};

let home: string;
let daemon: Daemon;
let project: Project;
const api = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
  daemon.fetch(new Request(`http://factory.test${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: `Bearer ${daemon.secret}`, "content-type": "application/json" } }));
const read = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
const settle = async () => {
  for (let i = 0; i < 4; i++) {
    daemon.tick();
    await Bun.sleep(15);
  }
};

beforeEach(async () => {
  started.length = 0;
  home = mkdtempSync(join(tmpdir(), "factory-knowledge-"));
  daemon = startDaemon({ home, port: 0, tokenSource: "cards-keychain", syncOverlapMs: 0 }, { clickup: async () => Promise.reject(new Error("no ClickUp here")), listen: false, loop: false, launcher });
  project = await read<Project>(api("/projects", { name: "atlas", repoPath: home, settings: { agent: { testCommand: "true" } } }));
});
afterEach(() => {
  daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

// A work with a worktree, as after go; its stages aren't run unless queued.
function work(title: string) {
  const w = daemon.db.works.create(project.id, { title, summary: "", rationale: "", cards: [], contextSnapshot: "" });
  const path = join(home, "tree");
  mkdirSync(path, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", path]);
  Bun.spawnSync(["git", "-C", path, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
  daemon.db.works.setCheckout(w.id, "b", path);
  daemon.db.works.addArtifact({ workId: w.id, kind: "base_sha", ref: "HEAD" });
  daemon.db.works.createStages(w.id);
  daemon.db.works.setStatus(w.id, "active");
  return w;
}
const run = async (type: string, workId: string) => {
  daemon.db.jobs.enqueue({ projectId: project.id, type, workId, maxAttempts: 1, dedupeKey: crypto.randomUUID() });
  await settle();
  return started.at(-1)!;
};
const finishWork = async (workId: string, status: "delivered" | "waiting") => {
  daemon.db.works.setStatus(workId, status, status === "waiting" ? "The worktree failed" : null);
  // As the dispatcher logs it; the next tick's timer wakes the dispatcher.
  daemon.db.events.append({ kind: `work.${status}`, source: "test", projectId: project.id, workId });
  daemon.dispatcher.drain();
  await settle();
  return started.at(-1)!;
};
const nothing = { version: 1, add: [], edit: [], confirm: [], settings: [] };
const script = "#!/bin/sh\nrm -f fixtures.db && just seed\n";
const list = () => read<KnowledgeList>(api(`/knowledge?project=${project.id}`));

test("a work that ran fine sends learn only its outcome, with the rest in files; nothing learned is fine", async () => {
  const w = work("One");
  const dev = await run("development", w.id);
  end(dev.dir, null, bash("1", "just e2e", true));
  daemon.db.works.addArtifact({ workId: w.id, kind: "plan", content: "THE PLAN" });
  daemon.db.works.addArtifact({ workId: w.id, kind: "dev_summary", content: "Added the export." });
  daemon.db.jobs.finishRun(dev.dir.split("/").at(-1)!, { outcome: "succeeded" });
  daemon.db.jobs.setState(daemon.db.jobs.ofWork(w.id)[0]!.id, "succeeded");

  const learn = await finishWork(w.id, "delivered");
  expect(learn.title).toContain("learning from WO-1");
  expect(learn.claude.tools).toBe("Read");
  expect(learn.systemPrompt).toContain("not to bloat it");
  expect(learn.prompt).toContain("every step passed on its first try");
  expect(learn.prompt).toContain("Added the export.");
  for (const detail of ["THE PLAN", "just e2e", "what-knowledge-is-for"]) expect(learn.prompt).not.toContain(detail);
  const file = (end: string) => readFileSync(learn.prompt.split("\n").flatMap((l) => l.match(/^- (\/.+?): /)?.[1] ?? []).find((f) => f.endsWith(end))!, "utf8");
  expect(file("plan.md")).toContain("THE PLAN");
  expect(file("-commands.md")).toContain("failed just e2e");
  expect(file("knowledge.md")).toContain("what-knowledge-is-for");

  end(learn.dir, nothing);
  await settle();
  expect(daemon.db.jobs.ofWork(w.id).find((j) => j.type === "learn")!.state).toBe("succeeded");
  expect(daemon.db.knowledge.changes(project.id)).toEqual([]);
  // Once per outcome.
  const before = started.length;
  await finishWork(w.id, "delivered");
  expect(started).toHaveLength(before);
});

test("what's learned reaches the next run; a script and a setting only once approved", async () => {
  const learn = await finishWork(work("One").id, "waiting");
  expect(learn.prompt).toContain("It got stuck");
  end(learn.dir, {
    ...nothing,
    add: [
      { scope: "project", kind: "context", title: "Seed before e2e", summary: "Before the e2e suite.", body: "Run `just seed` first.", jobs: ["development"], reason: "It failed without." },
      { scope: "project", kind: "script", title: "reset-fixtures.sh", summary: "Resets the fixtures.", body: script, jobs: [], reason: "Done by hand twice." },
    ],
    settings: [{ key: "worktree.setup", value: "touch ../setup-ran", reason: "The worktree had no packages." }],
  });
  await settle();
  const got = await list();
  expect(got.entries.filter((e) => e.projectId).map((e) => e.title)).toEqual(["Seed before e2e"]);
  expect(got.proposed.map((c) => c.after.title)).toEqual(["reset-fixtures.sh", "worktree.setup"]);
  const settings = () => read<Settings>(api(`/projects/${project.id}/settings`));
  expect((await settings()).worktree.setup).toBe("");
  // What the run learned, each as it stands.
  const runId = learn.dir.split("/").at(-1)!;
  const learned = async () => (await read<RunLearned>(api(`/runs/${runId}/learned`))).changes.map((c) => `${c.after.title}:${c.state}`);
  expect(await learned()).toEqual(["Seed before e2e:applied", "reset-fixtures.sh:proposed", "worktree.setup:proposed"]);

  const two = work("Two");
  const first = await run("development", two.id);
  expect(first.systemPrompt).toStartWith("You are factory's Development step.");
  expect(first.systemPrompt).toContain("Run `just seed` first.");
  expect(first.systemPrompt).not.toContain("reset-fixtures");
  daemon.db.jobs.finishRun(first.dir.split("/").at(-1)!, { outcome: "succeeded" });
  daemon.db.works.setStatus(two.id, "cancelled");

  for (const c of got.proposed) expect((await api(`/knowledge/changes/${c.id}/approve`, {})).status).toBe(200);
  expect((await settings()).worktree.setup).toBe("touch ../setup-ran");
  // Approved shows once, as approved.
  expect(await learned()).toEqual(["Seed before e2e:applied", "reset-fixtures.sh:approved", "worktree.setup:approved"]);
  // Approved again: it's decided.
  expect((await api(`/knowledge/changes/${got.proposed[0]!.id}/approve`, {})).status).toBe(409);

  // The first run is still watched: it's left running, so the slot is freed by ending it.
  end(first.dir, null);
  await settle();
  const second = await run("development", work("Three").id);
  // The approved setup ran in the worktree, made before it changed, before Development started.
  expect(existsSync(join(second.cwd, "..", "setup-ran"))).toBe(true);
  const path = second.systemPrompt.match(/- (\/\S+reset-fixtures\.sh): Resets/)![1]!;
  expect(readFileSync(path, "utf8")).toBe(script);
  expect((second.claude.settings as { permissions: { allow: string[] } }).permissions.allow).toContain(`Bash(${path})`);
  expect(second.claude.addDirs!.some((d) => path.startsWith(d))).toBe(true);
  end(second.dir, null, bash("1", `${path} --all`, false));
  await settle();
  const usage = Object.fromEntries((await list()).entries.map((e) => [e.title, e.usage]));
  expect(usage["reset-fixtures.sh"]).toMatchObject({ given: 1, called: 1 });
  expect(usage["Seed before e2e"]).toMatchObject({ given: 2, called: 0 });
});

test("your own entries are pinned; a prune archives others, and a restore brings them back, settings too", async () => {
  const add = (title: string, o: object = {}) => read<KnowledgeEntry>(api("/knowledge", { scope: project.id, kind: "context", title, body: "x", ...o }));
  const mine = await add("Mine");
  const old = await add("Old", { pinned: false });
  expect(mine.pinned).toBe(true);
  // Your settings edits are in the same history.
  await api(`/projects/${project.id}/settings`, { worktree: { setup: "make" } }, "PATCH");
  const changes = () => read<KnowledgeChange[]>(api(`/knowledge/changes?scope=${project.id}`));
  expect((await changes())[0]).toMatchObject({ actor: "user", after: { kind: "setting", title: "worktree.setup", body: "make" } });
  const addedOld = (await changes()).find((c) => c.entryId === old.id)!;

  expect((await api("/knowledge/prune", { scope: project.id })).status).toBe(202);
  await settle();
  const prune = started.at(-1)!;
  expect(prune.prompt).toContain(`<entry id="${old.id}">`);
  expect(prune.prompt).not.toContain(`<entry id="${mine.id}">`);
  end(prune.dir, { version: 1, archive: [{ id: old.id, reason: "Nothing uses it." }], merge: [], edit: [] });
  await settle();
  const archived = async () => (await list()).entries.find((e) => e.id === old.id)!.archived;
  expect(await archived()).toBe(true);
  expect((await changes())[0]).toMatchObject({ actor: "prune", action: "archive", reason: "Nothing uses it." });
  expect(daemon.db.knowledge.get(old.id)!.reviewedAt).not.toBeNull();

  expect(await read<unknown[]>(api("/knowledge/restore/plan", { scope: project.id, seq: addedOld.seq }))).toHaveLength(2);
  expect(await read(api("/knowledge/restore", { scope: project.id, seq: addedOld.seq }))).toEqual({ changes: 2 });
  expect(await archived()).toBe(false);
  expect((await read<Settings>(api(`/projects/${project.id}/settings`))).worktree.setup).toBe("");
});

test("presets are listed but read-only, and a bad entry is refused", async () => {
  const preset = (await list()).entries.find((e) => e.id === "preset:planning")!;
  expect(preset.body).toContain("Planning step");
  expect((await api("/knowledge/preset:planning", { body: "x" }, "PATCH")).status).toBe(409);
  expect((await api("/knowledge", { scope: project.id, kind: "limitation", title: "T", body: "b" })).status).toBe(400);
  expect((await api("/knowledge", { scope: "nope", kind: "context", title: "T", body: "b" })).status).toBe(404);
  expect(existsSync(join(home, "factory.db"))).toBe(true);
});
