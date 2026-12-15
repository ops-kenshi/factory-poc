import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect, TokenError } from "@factory/clickup";
import { git } from "@factory/git";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon.ts";

// A fake ClickUp: workspace T1 → space S1 → folder F1 with lists L1 and L2.
const fakeFetch = async (url: string) => {
  const path = new URL(url).pathname.replace("/api/v2", "");
  const routes: Record<string, unknown> = {
    "/team": { teams: [{ id: 1, name: "Acme" }] },
    "/team/1/space": { spaces: [{ id: "S1", name: "Engineering", color: "#7b68ee" }, { id: "S2", name: "Ops", color: "red" }] },
    "/space/S1/folder": { folders: [{ id: "F1", name: "Sprint", lists: [{ id: "L1", name: "Web" }, { id: "L2", name: "API" }] }] },
    "/folder/F1": { id: "F1", name: "Sprint", lists: [{ id: "L1", name: "Web" }, { id: "L2", name: "API" }] },
    "/list/L1": { id: "L1", name: "Web", statuses: [{ status: "to do", orderindex: 0 }, { status: "AI ready", orderindex: 1 }, { status: "done", type: "closed", orderindex: 2 }] },
    "/list/L2": { id: "L2", name: "API", statuses: [{ status: "to do", orderindex: 0 }, { status: "done", type: "closed", orderindex: 1 }] },
  };
  return path in routes ? Response.json(routes[path]) : new Response("not found", { status: 404 });
};

let home: string;
let daemon: Daemon;
let noToken = false;
const api = (path: string, init: RequestInit = {}) =>
  daemon.fetch(
    new Request(`http://factory.test${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.secret}`, "content-type": "application/json" },
    }),
  );
const read = async (res: Response | Promise<Response>) => (await (await res).json()) as Record<string, any>;

beforeEach(() => {
  noToken = false;
  home = realpathSync(mkdtempSync(join(tmpdir(), "factory-setup-")));
  daemon = startDaemon(
    { home, port: 0, tokenSource: "cards-keychain", syncOverlapMs: 0 },
    {
      clickup: async () => {
        if (noToken) throw new TokenError("No ClickUp token in the keychain");
        return connect("pk_test", fakeFetch);
      },
      listen: false,
    },
  );
});
afterEach(() => {
  daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

test("browses ClickUp down to a folder's statuses, with a first guess per step", async () => {
  expect(await read(api("/setup/clickup/teams"))).toEqual([{ id: "1", name: "Acme" }] as any);
  // A space's colour comes through when it's a #rrggbb colour, and is left out otherwise.
  expect(await read(api("/setup/clickup/teams/1/spaces"))).toEqual([
    { id: "S1", name: "Engineering", color: "#7b68ee" },
    { id: "S2", name: "Ops" },
  ] as any);
  expect((await read(api("/setup/clickup/spaces/S1/folders")))[0].lists).toHaveLength(2);
  const s = await read(api("/setup/clickup/folders/F1/statuses"));
  expect(s.statuses.map((x: { status: string }) => x.status)).toEqual(["to do", "AI ready", "done"]);
  expect(s.mismatched).toBe(true);
  expect(s.guess["ready for ai"]).toBe("AI ready");
});

test("a missing token is a 502 that says how to fix it", async () => {
  noToken = true;
  const res = await api("/setup/clickup/teams");
  expect(res.status).toBe(502);
  expect((await read(res)).error).toContain("just preflight");
});

test("inspects a repo and times a throwaway worktree", async () => {
  const repo = join(home, "repo");
  await git(home, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "justfile"), "test:\n    true\n");
  await git(repo, "add", "-A");
  await git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");

  const info = await read(api("/setup/repo/inspect", { method: "POST", body: JSON.stringify({ path: repo }) }));
  expect(info).toMatchObject({ root: repo, baseBranch: "main", testCommand: "just test" });

  const tried = await read(
    api("/setup/worktree/try", { method: "POST", body: JSON.stringify({ repoPath: repo, worktree: { setup: "echo ok" } }) }),
  );
  expect(tried.ok).toBe(true);
  expect(tried.ms).toBeGreaterThanOrEqual(0);

  const bad = await api("/setup/repo/inspect", { method: "POST", body: JSON.stringify({ path: join(home, "nope") }) });
  expect(bad.status).toBe(400);
});

test("a clone goes into the folder itself; one with things in it is cleared aside first, and put back on failure", async () => {
  const src = join(home, "src", "app");
  await git(home, "init", "-q", "-b", "main", src);
  writeFileSync(join(src, "README.md"), "hi\n");
  await git(src, "add", "-A");
  await git(src, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  const post = (path: string, b: unknown) => api(path, { method: "POST", body: JSON.stringify(b) });
  const plan = (folder: string) => read(post("/setup/repo/clone-plan", { url: src, folder }));

  // An empty folder, or one that doesn't exist: the repo goes straight into it.
  const empty = join(home, "empty");
  mkdirSync(empty);
  expect(await plan(empty)).toEqual({ path: empty, into: "folder", folderExists: true });
  const fresh = join(home, "new", "place");
  expect(await plan(fresh)).toEqual({ path: fresh, into: "folder", folderExists: false });
  const cloned = await read(post("/setup/repo/clone", { url: src, path: fresh }));
  expect(cloned.path).toBe(fresh);
  expect(existsSync(join(fresh, "README.md"))).toBe(true);
  expect(await read(post("/setup/repo/inspect", { path: fresh }))).toMatchObject({ path: fresh, root: fresh });

  // A folder with things in it: they'd be cleared, and the plan lists them.
  const work = join(tmpdir(), `factory-clear-${Date.now()}`);
  mkdirSync(join(work, "old"), { recursive: true });
  writeFileSync(join(work, "notes.txt"), "keep me");
  try {
    const p = await plan(work);
    expect(p).toMatchObject({ path: work, into: "clear", folderExists: true, contents: { count: 2, names: ["notes.txt", "old"] } });
    expect(p.contents.holdIn).toBe(join(home, "cleared"));
    // Never cleared without asking.
    expect((await post("/setup/repo/clone", { url: src, path: work })).status).toBe(400);
    expect(readFileSync(join(work, "notes.txt"), "utf8")).toBe("keep me");

    // A clone that fails puts everything back.
    expect((await post("/setup/repo/clone", { url: join(home, "nope"), path: work, clear: true })).status).toBe(400);
    expect(readdirSync(work).sort()).toEqual(["notes.txt", "old"]);
    expect(readFileSync(join(work, "notes.txt"), "utf8")).toBe("keep me");

    // Cleared: the repo is the folder, and what was there is kept under ~/.factory/cleared.
    const done = await read(post("/setup/repo/clone", { url: src, path: work, clear: true }));
    expect(done.path).toBe(work);
    expect(readdirSync(work).sort()).toEqual([".git", "README.md"]);
    const held = readdirSync(join(home, "cleared"));
    expect(held).toHaveLength(1);
    expect(readFileSync(join(home, "cleared", held[0]!, "notes.txt"), "utf8")).toBe("keep me");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // Never cleared: /, factory's own state folder or anything holding it, a project's repo.
  for (const folder of ["/", home, join(home, "..")]) expect((await post("/setup/repo/clone-plan", { url: src, folder })).status).toBe(400);
  expect((await post("/setup/repo/clone", { url: src, path: home, clear: true })).status).toBe(400);
  expect(existsSync(join(home, "factory.db"))).toBe(true);
});
