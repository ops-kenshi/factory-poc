import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect } from "@factory/clickup";
import { type Card, codeVersion, type FactoryEvent, type Project, type Settings, type SyncResult, type SyncState } from "@factory/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon.ts";

// A fake ClickUp folder F1 with one list; `tasks` is what the list holds.
let tasks: Record<string, unknown>[] = [];
const requests: string[] = [];
const fakeFetch = async (url: string) => {
  const u = new URL(url);
  requests.push(u.pathname + u.search);
  if (u.pathname.endsWith("/folder/F1/list")) return Response.json({ lists: [{ id: "L1" }] });
  if (u.pathname.endsWith("/list/L1/task")) {
    const since = Number(u.searchParams.get("date_updated_gt") ?? 0);
    return Response.json({ tasks: tasks.filter((t) => Number(t.date_updated) > since) });
  }
  return new Response("not found", { status: 404 });
};
const task = (id: string, updated: number, status: string) => ({
  id,
  name: `Card ${id}`,
  url: `https://app.clickup.com/t/${id}`,
  tags: [],
  list: { id: "L1" },
  status: { status, type: "custom" },
  date_updated: String(updated),
});

let home: string;
let daemon: Daemon;
const BASE = "http://factory.test";
const raw = (path: string, init: RequestInit = {}) => daemon.fetch(new Request(`${BASE}${path}`, init));
const api = (path: string, init: RequestInit = {}) =>
  raw(path, { ...init, headers: { authorization: `Bearer ${daemon.secret}`, "content-type": "application/json", ...init.headers } });
const read = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;

beforeEach(() => {
  tasks = [task("a", 1_000, "to do"), task("b", 2_000, "ready for ai")];
  requests.length = 0;
  home = mkdtempSync(join(tmpdir(), "factory-home-"));
  daemon = startDaemon(
    { home, port: 0, tokenSource: "cards-keychain", syncOverlapMs: 100 },
    { clickup: async () => connect("pk_test", fakeFetch), listen: false },
  );
});

afterEach(() => {
  daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

async function createProject(): Promise<Project> {
  const res = await api("/projects", {
    method: "POST",
    body: JSON.stringify({ name: "atlas", repoPath: home, settings: { clickup: { folderId: "F1" } } }),
  });
  expect(res.status).toBe(201);
  return read<Project>(res);
}

test("health is open, everything else needs the secret", async () => {
  expect((await raw("/health")).status).toBe(200);
  // The code it loaded, for the TUI to compare with the checkout's.
  expect((await read<{ code: string }>(raw("/health"))).code).toBe(codeVersion());
  expect((await raw("/projects")).status).toBe(401);
  expect((await raw("/projects", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await api("/nope")).status).toBe(404);
  expect((await api("/projects", { method: "DELETE" })).status).toBe(405);
  expect((await api("/projects")).status).toBe(200);
});

test("a sync stores the folder's cards, then asks only for newer changes", async () => {
  const p = await createProject();
  const first = await read<SyncResult>(api(`/projects/${p.id}/sync`, { method: "POST" }));
  expect(first).toMatchObject({ fetched: 2, changed: 2, cursorMs: 2_000 });

  tasks.push(task("c", 3_000, "ready for ai"));
  const second = await read<SyncResult>(api(`/projects/${p.id}/sync`, { method: "POST" }));
  expect(second).toMatchObject({ changed: 1, cursorMs: 3_000 });
  expect(requests.at(-1)).toContain("date_updated_gt=1900");

  const ready = await read<Card[]>(api(`/projects/${p.id}/cards?status=ready%20for%20ai`));
  expect(ready.map((c) => c.id)).toEqual(["c", "b"]);

  const events = await read<FactoryEvent[]>(api(`/events?project=${p.id}`));
  expect(events.filter((e) => e.kind === "card.upserted").map((e) => e.cardId)).toEqual(["a", "b", "c"]);
});

test("the cards' descriptions come by card id, without the cards that have none", async () => {
  // Before the project: making one starts a sync.
  tasks = [
    { ...task("a", 1_000, "to do"), text_content: " Export the orders. ", description: "other" },
    { ...task("b", 2_000, "to do"), text_content: "", description: "From the description." },
    { ...task("c", 3_000, "to do"), text_content: "", description: null },
  ];
  const p = await createProject();
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  expect(await read<Record<string, string>>(api(`/projects/${p.id}/cards/descriptions`))).toEqual({ a: "Export the orders.", b: "From the description." });
  expect((await api("/projects/nope/cards/descriptions")).status).toBe(404);
});

test("a full sync every 6 hours marks the cards that left the folder gone", async () => {
  const p = await createProject();
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  tasks = tasks.filter((t) => t.id !== "a");
  // An incremental sync can't see a card leave.
  expect(await read<SyncResult>(api(`/projects/${p.id}/sync`, { method: "POST" }))).toMatchObject({ changed: 0 });
  expect(daemon.db.cards.get(p.id, "a")?.goneAt).toBeNull();

  daemon.db.sqlite.run("UPDATE sync_state SET last_finished_at = last_finished_at - 21600000 WHERE source = 'clickup:full'");
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  expect(requests.at(-1)).not.toContain("date_updated_gt");
  expect(daemon.db.cards.get(p.id, "a")?.goneAt).not.toBeNull();
  expect((await read<Card[]>(api(`/projects/${p.id}/cards`))).map((c) => c.id)).toEqual(["b"]);
  const events = await read<FactoryEvent[]>(api(`/events?project=${p.id}`));
  expect(events.filter((e) => e.kind === "card.gone").map((e) => e.cardId)).toEqual(["a"]);

  // A gone card that comes back is live again.
  tasks.push(task("a", 5_000, "to do"));
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  expect(daemon.db.cards.get(p.id, "a")?.goneAt).toBeNull();
});

test("a failed sync is recorded and reported", async () => {
  const res = await api("/projects", { method: "POST", body: JSON.stringify({ name: "x", repoPath: home }) });
  const p = await read<Project>(res);
  const sync = await api(`/projects/${p.id}/sync`, { method: "POST" });
  expect(sync.status).toBe(502);
  expect((await read<SyncState>(api(`/projects/${p.id}/sync`))).lastError).toContain("No ClickUp folder");
});

test("settings: a patch merges, a bad one is refused", async () => {
  const p = await createProject();
  const ok = await api(`/projects/${p.id}/settings`, { method: "PATCH", body: JSON.stringify({ agent: { testCommand: "bun test" } }) });
  expect((await read<Settings>(ok)).agent.testCommand).toBe("bun test");
  const bad = await api(`/projects/${p.id}/settings`, { method: "PATCH", body: JSON.stringify({ sync: { intervalMinutes: "soon" } }) });
  expect(bad.status).toBe(400);
});

test("the event stream replays from a seq, then sends live events", async () => {
  const p = await createProject();
  const abort = new AbortController();
  const res = await api(`/events/stream?after=0&project=${p.id}`, { signal: abort.signal });
  const reader = res.body!.getReader();
  const seen: string[] = [];
  let text = "";
  const read = async (until: string) => {
    while (!seen.includes(until)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
      const blocks = text.split("\n\n");
      text = blocks.pop()!;
      for (const b of blocks) {
        const data = b.split("\n").find((l) => l.startsWith("data: "));
        if (data) seen.push((JSON.parse(data.slice(6)) as FactoryEvent).kind);
      }
    }
  };
  await read("project.created");
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  await read("sync.finished");
  abort.abort();
  expect(seen[0]).toBe("project.created");
  expect(seen).toContain("card.upserted");
});

test("a settings change is kept with its values and the reason, and the newest events come first", async () => {
  const p = await createProject();
  await api(`/projects/${p.id}/settings?why=faster`, { method: "PATCH", body: JSON.stringify({ sync: { intervalMinutes: 7 } }) });
  await api(`/projects/${p.id}/settings`, { method: "PATCH", body: JSON.stringify({ sync: { intervalMinutes: 9 } }) });
  const history = await read<{ payload: unknown }[]>(api(`/projects/${p.id}/settings/history`));
  expect(history.map((e) => e.payload)).toEqual([
    { sections: ["sync"], changes: [{ key: "sync.intervalMinutes", before: 7, after: 9 }] },
    { sections: ["sync"], changes: [{ key: "sync.intervalMinutes", before: 5, after: 7 }], why: "faster" },
  ]);
  const last = await read<{ seq: number }[]>(api("/events?last=2"));
  expect(last).toHaveLength(2);
  expect(last[0]!.seq).toBe(last[1]!.seq + 1);
});
