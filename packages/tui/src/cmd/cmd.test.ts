// `<alias> cmd …` against the daemon's real API (called directly, without a port).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { codeVersion, DaemonError, type DaemonClient, type Health, type MachineConfig, type Project, statePaths } from "@factory/core";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "../../../daemon/src/daemon.ts";
import { backupDb, reload, type ReloadDeps } from "./daemon.ts";
import { runCmd } from "./index.ts";
import { Ctx, type Env, Failed, parseArgs } from "./kit.ts";

let home: string;
let daemon: Daemon;
let atlas: Project;
let env: Env;
let up: Health | null;
let posts: string[];

const call = async (method: string, path: string, body?: unknown) => {
  if (method !== "GET") posts.push(`${method} ${path}`);
  const res = await daemon.fetch(new Request(`http://factory.test${path}`, { method, headers: { authorization: `Bearer ${daemon.secret}` }, body: body === undefined ? undefined : JSON.stringify(body) }));
  const data = (await res.json()) as { error?: string };
  if (!res.ok) throw new DaemonError(res.status, data.error ?? "");
  return data;
};
const addProject = async (name: string) => {
  mkdirSync(join(home, name), { recursive: true });
  const settings = { statuses: { "ready for ai": "ready", "ai working": "doing", "ready for human": "review" }, agent: { testCommand: "true" } };
  return (await call("POST", "/projects", { name, repoPath: join(home, name), settings })) as unknown as Project;
};
const addWork = (title: string, status?: "active" | "waiting" | "delivered") => {
  const w = daemon.db.works.create(atlas.id, { title, summary: "", rationale: "", cards: [], contextSnapshot: "" });
  if (status) daemon.db.works.setStatus(w.id, status, status === "waiting" ? "Development failed" : null);
  return w;
};

async function sf(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await runCmd(argv, env, { out: (t) => (out += t), err: (t) => (err += t) });
  return { code, out, err };
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "factory-cmd-")));
  posts = [];
  const none = { start: async () => ({ tmuxSession: "s" }), state: () => ({ state: "running" as const }), kill: () => {} };
  daemon = startDaemon(
    { home: join(home, "state"), port: 0, tokenSource: "cards-keychain", syncOverlapMs: 0 },
    { clickup: async () => Promise.reject(new Error("no ClickUp here")), listen: false, loop: false, launcher: none, gh: null },
  );
  up = { ok: true, pid: 1, startedAt: 0, code: "old" };
  const client = {
    health: async () => up,
    get: (p: string) => call("GET", p),
    post: (p: string, b?: unknown) => call("POST", p, b),
    patch: (p: string, b: unknown) => call("PATCH", p, b),
    del: (p: string) => call("DELETE", p),
  } as unknown as DaemonClient;
  env = { config: { alias: "sf", home: join(home, "state"), port: 1 } as MachineConfig, client, cwd: "/", stdin: async () => "from stdin", progress: () => {} };
  atlas = await addProject("atlas");
  posts = [];
});
afterEach(() => {
  daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

test("help, wrong arguments, and a daemon that can't be reached each have their exit code", async () => {
  expect((await sf()).out).toContain("work run <WO-n…|all> [--dry-run]");
  expect((await sf("work")).out).not.toContain("settings set");
  for (const bad of [["nope"], ["toString"], ["work", "fly"], ["work", "show"], ["work", "list", "extra"], ["work", "list", "--wat"], ["work", "list", "--status"], ["settings", "set", "agent.testCommand"]]) expect((await sf(...bad)).code).toBe(2);
  up = null;
  const r = await sf("work", "list", "--json");
  expect(r.code).toBe(3);
  expect(JSON.parse(r.out).error).toContain("not running");
  expect((await sf("work", "--help")).code).toBe(0);
});

test("the project is the only one, then the one whose repo you're in, then the one you name", async () => {
  expect((await sf("project", "show")).out).toContain("atlas");
  await addProject("atlas-two");
  const r = await sf("project", "show");
  expect([r.code, r.err]).toEqual([2, expect.stringContaining("atlas, atlas-two")]);
  env = { ...env, cwd: join(home, "atlas-two", "src") };
  expect((await sf("project", "show")).out).toStartWith("atlas-two");
  expect((await sf("project", "show", "-p", "Atlas")).out).toStartWith("atlas\n");
  expect((await sf("project", "show", "-p", "x")).code).toBe(1);
});

test("run all starts the pending works, retries the waiting ones and leaves the rest", async () => {
  // The retried job fails at once (no worktree): no learn run after it, which would outlive the test.
  expect((await sf("settings", "set", "knowledge.learn", "false")).code).toBe(0);
  posts = [];
  const pending = addWork("one");
  const stuck = addWork("two", "waiting");
  daemon.db.jobs.enqueue({ projectId: atlas.id, type: "development", workId: stuck.id, maxAttempts: 2, dedupeKey: "d" });
  daemon.db.jobs.setState(daemon.db.jobs.ofWork(stuck.id)[0]!.id, "failed");
  addWork("three", "active");
  addWork("four", "delivered");

  const dry = await sf("work", "run", "all", "--dry-run");
  expect(dry.out.split("\n")).toEqual(["WO-1  would be started   one", "WO-2  would be retrying  two"]);
  expect(posts).toEqual([]);

  const r = await sf("work", "run", "all", "--json");
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out).map((x: { work: string; did: string }) => [x.work, x.did])).toEqual([["WO-1", "go"], ["WO-2", "retry"]]);
  expect(posts).toEqual([`POST /works/${pending.id}/go`, `POST /works/${stuck.id}/retry`]);
  expect(daemon.db.works.get(pending.id)!.status).toBe("active");
  expect(daemon.db.works.get(stuck.id)!.status).toBe("active");
});

test("one work that's refused doesn't stop the others, and `all` is only for run and wait", async () => {
  addWork("one", "delivered");
  const two = addWork("two");
  const r = await sf("work", "go", "wo-1", "2");
  expect(r.code).toBe(1);
  expect(r.out).toContain("WO-1 is delivered, not pending");
  expect(daemon.db.works.get(two.id)!.status).toBe("active");
  expect((await sf("work", "cancel", "all")).code).toBe(2);
  expect((await sf("work", "show", "WO-9")).code).toBe(1);
});

test("show says why a work is stuck; wait stops on it, or when time is up", async () => {
  addWork("stuck \x1b[2Jhere", "waiting");
  const r = await sf("work", "show", "WO-1");
  expect(r.out).toContain("waiting: Development failed");
  expect(r.out).not.toContain("\x1b");
  expect((await sf("work", "wait", "WO-1")).code).toBe(1);
  addWork("busy", "active");
  expect((await sf("work", "wait", "WO-2", "--timeout", "1")).out).toContain("still running");
  addWork("done", "delivered");
  expect((await sf("work", "wait", "WO-3")).code).toBe(0);
});

test("settings: read, set by type, add to and take out of lists, and the history of it", async () => {
  expect((await sf("settings", "get", "agent.testCommand")).out).toBe("true");
  expect((await sf("settings", "set", "agent.testComand", "x")).code).toBe(1);
  expect((await sf("settings", "set", "delivery.draftPr", "yes")).code).toBe(2);
  expect((await sf("settings", "set", "models.planning.model", "gpt")).code).toBe(1);
  expect((await sf("settings", "set", "delivery.draftPr", "true", "--why", "reviews first")).out).toBe("delivery.draftPr: false → true");
  expect((await sf("settings", "set", "models.planning.effort", "high")).code).toBe(0);
  expect((await sf("settings", "set", "statuses.ready for ai", "null")).code).toBe(0);
  expect((await sf("settings", "add", "agent.allowBash", "Bash(just lint *)")).code).toBe(0);
  expect((await sf("settings", "add", "agent.allowBash", "Bash(just lint *)")).out).toContain("is that already");
  expect((await sf("settings", "add", "agent.testCommand", "x")).code).toBe(2);
  expect((await sf("settings", "set", "agent.allowBash", "x")).code).toBe(2);
  const s = daemon.db.settings.get(atlas.id);
  expect(s.models.planning).toEqual({ model: "default", effort: "high" });
  expect(s.statuses["ready for ai"]).toBeNull();
  expect(s.agent.allowBash).toEqual(["Bash(just lint *)"]);
  expect((await sf("settings", "remove", "agent.allowBash", "Bash(just lint *)")).code).toBe(0);
  expect((await sf("settings", "remove", "agent.allowBash", "Bash(just lint *)")).code).toBe(1);
  const history = (await sf("settings", "history")).out.split("\n");
  expect(history[0]).toContain('["Bash(just lint *)"] → []');
  expect(history.at(-1)).toContain("delivery.draftPr       false → true  (reviews first)");
});

test("knowledge: add, change, archive, bring back, and restore to an earlier change", async () => {
  const add = await sf("knowledge", "add", "--title", "Lint first", "--body", "-", "--why", "it saves a run", "--json");
  expect(add.code).toBe(0);
  const { id, body, projectId } = JSON.parse(add.out);
  expect([body, projectId]).toEqual(["from stdin", atlas.id]);
  const end = id.slice(-8);
  expect((await sf("knowledge", "list")).out).toMatch(new RegExp(`${end} +project +context`));
  expect((await sf("knowledge", "edit", end)).code).toBe(2);
  expect((await sf("knowledge", "edit", end, "--title", "Lint last")).code).toBe(0);
  expect((await sf("knowledge", "archive", end)).code).toBe(0);
  expect(daemon.db.knowledge.get(id)!.archived).toBe(true);
  expect((await sf("knowledge", "history")).out).toContain("it saves a run");
  const first = JSON.parse((await sf("knowledge", "history", "--json")).out).at(-1).seq;
  expect((await sf("knowledge", "restore", String(first), "--dry-run")).out).toContain("Lint first");
  expect(daemon.db.knowledge.get(id)!.archived).toBe(true);
  await sf("knowledge", "restore", String(first));
  expect(daemon.db.knowledge.get(id)).toMatchObject({ title: "Lint first", archived: false });
  expect((await sf("knowledge", "add", "--kind", "limitation", "--title", "It can't", "--body", "x", "--json")).out).toContain('"projectId": null');
});

test("api calls any route", async () => {
  expect(JSON.parse((await sf("api", "get", "/projects")).out)[0].name).toBe("atlas");
  await sf("api", "PATCH", `/projects/${atlas.id}/settings`, '{"sync":{"intervalMinutes":9}}');
  expect(daemon.db.settings.get(atlas.id).sync.intervalMinutes).toBe(9);
  expect((await sf("api", "POST", "/projects", "{nope")).code).toBe(2);
  expect((await sf("api", "GET", "/nope")).code).toBe(1);
});

const reloading = (o: Partial<ReloadDeps>, ...argv: string[]) => {
  const did: string[] = [];
  const c = reload({
    check: async (a) => (did.push(a.join(" ")), { ok: true, output: "" }),
    stop: async () => (did.push("stop"), 0),
    start: async () => (did.push("start"), (up = { ...up!, code: codeVersion() }), 0),
    settleMs: 0,
    which: (n) => `/bin/${n}`,
    ...o,
  });
  return { did, result: c.run(new Ctx(env, parseArgs(argv, c.options))) };
};

test("reload checks the code, backs up the db, then restarts; a failed check leaves the daemon alone", async () => {
  const bad = reloading({ check: async () => ({ ok: false, output: "error TS1" }) });
  expect(bad.result).rejects.toThrow("error TS1");
  await bad.result.catch(() => {});
  expect(bad.did).toEqual([]);

  const bare = reloading({ which: (n) => (n === "tmux" ? null : n) });
  expect(bare.result).rejects.toThrow("tmux can't be found");
  await bare.result.catch(() => {});
  expect(bare.did).toEqual([]);

  const good = reloading({});
  expect((await good.result).data).toMatchObject({ reloaded: true });
  expect(good.did).toEqual(["bun run typecheck", "bun test", "stop", "start"]);
  expect(readdirSync(statePaths(env.config.home).backups).filter((f) => f.endsWith(".db"))).toHaveLength(1);

  const again = reloading({});
  expect((await again.result).data).toEqual({ reloaded: false });
  expect(again.did).toEqual([]);

  up = { ...up!, code: "old" };
  const stale = reloading({ start: async () => 0 }, "--skip-tests");
  expect(stale.result).rejects.toBeInstanceOf(Failed);
  await stale.result.catch(() => {});
  expect(stale.did).toEqual(["bun run typecheck", "stop"]);
});

test("reload waits for what the daemon does itself, not for Claude's runs", async () => {
  const w = addWork("one", "active");
  const lease = (type: string) => {
    daemon.db.jobs.enqueue({ projectId: atlas.id, type, workId: w.id, maxAttempts: 1, dedupeKey: type });
    const j = daemon.db.jobs.ofWork(w.id).find((x) => x.type === type)!;
    daemon.db.jobs.setState(j.id, "leased");
    return j.id;
  };
  const id = lease("delivery");
  const busy = reloading({});
  expect(busy.result).rejects.toThrow("delivery");
  await busy.result.catch(() => {});
  expect(busy.did).not.toContain("stop");
  daemon.db.jobs.setState(id, "succeeded");
  lease("planning");
  const r = reloading({});
  await r.result;
  expect(r.did).toContain("start");
});

test("only the newest backups are kept", () => {
  const { backups } = statePaths(env.config.home);
  mkdirSync(backups, { recursive: true });
  for (const d of ["01", "02", "03"]) writeFileSync(join(backups, `factory-2026-01-${d}T00-00-00-000Z.db`), "");
  const made = backupDb(env.config, 2)!;
  expect(existsSync(made)).toBe(true);
  expect(readdirSync(backups).filter((f) => f.endsWith(".db"))).toHaveLength(2);
});
