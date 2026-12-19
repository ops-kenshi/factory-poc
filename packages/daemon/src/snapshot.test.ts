// Snapshots end to end against a fake ClickUp: footprints recorded by `tracked`, the restore plan checked against what
// ClickUp shows now, conflicts left alone unless overwritten, and no restore while a job is open.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect } from "@factory/clickup";
import type { ListStatusResult, Project, RestorePreview, RestoreResult, SnapshotTag } from "@factory/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon.ts";
import { tracked } from "./footprints.ts";
import { needsInfoComment } from "./stages.ts";

// The fake ClickUp: statuses per card and comments by id, plus every write made to it.
let statuses: Map<string, string>;
let comments: Map<string, { card: string; text: string }>;
let writes: string[];
let tags: Map<string, Set<string>>;
// The list each card is in (L1 unless said).
let listOf: Map<string, string>;
const fakeFetch = async (url: string, init?: RequestInit) => {
  const u = new URL(url);
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  let m = u.pathname.match(/\/task\/(\w+)\/tag\/([^/]+)$/);
  if (m) {
    const set = tags.get(m[1]!) ?? new Set<string>();
    const name = decodeURIComponent(m[2]!);
    if (method === "DELETE") set.delete(name);
    else set.add(name);
    tags.set(m[1]!, set);
    writes.push(`tag ${method === "DELETE" ? "-" : "+"} ${m[1]} ${name}`);
    return Response.json({});
  }
  m = u.pathname.match(/\/task\/(\w+)$/);
  if (m && method === "GET") return Response.json({ id: m[1], status: { status: statuses.get(m[1]!) }, tags: [...(tags.get(m[1]!) ?? [])].map((name) => ({ name })) });
  if (m && method === "PUT") {
    statuses.set(m[1]!, body.status);
    writes.push(`status ${m[1]} ${body.status}`);
    return Response.json({});
  }
  m = u.pathname.match(/\/task\/(\w+)\/comment$/);
  if (m && method === "POST") {
    const id = String(100 + comments.size);
    // Rich text: ClickUp writes comment_text itself (here, list items as "- " lines).
    const rich = (body.comment ?? []) as { text?: string; attributes?: { list?: unknown } }[];
    const text = body.comment_text ?? rich.map((b) => (b.text === "\n" && b.attributes?.list ? "\n" : (b.text ?? ""))).join("").trimEnd();
    comments.set(id, { card: m[1]!, text });
    return Response.json({ id: Number(id) });
  }
  if (m) return Response.json({ comments: [...comments].filter(([, c]) => c.card === m![1]).map(([id, c]) => ({ id, comment_text: c.text, date: "1" })) });
  m = u.pathname.match(/\/comment\/(\w+)$/);
  if (m && method === "DELETE") {
    comments.delete(m[1]!);
    writes.push(`delete ${m[1]}`);
    return Response.json({});
  }
  if (m && method === "PUT") {
    comments.set(m[1]!, { ...comments.get(m[1]!)!, text: body.comment_text });
    writes.push(`text ${m[1]}`);
    return Response.json({});
  }
  // Lists: each card's list, and every list's statuses.
  m = u.pathname.match(/\/list\/(\w+)\/task$/);
  if (m) {
    const page = Number(u.searchParams.get("page") ?? 0);
    const ids = page ? [] : [...statuses.keys()].filter((id) => (listOf.get(id) ?? "L1") === m![1]);
    return Response.json({ tasks: ids.map((id) => ({ id, name: `Card ${id}`, url: "u", tags: [], list: { id: listOf.get(id) ?? "L1" }, status: { status: statuses.get(id) }, date_updated: "1" })) });
  }
  m = u.pathname.match(/\/list\/(\w+)$/);
  if (m) return Response.json({ id: m[1], name: `List ${m[1]}`, statuses: ["backlog", "to do", "ready for ai"].map((status, orderindex) => ({ status, orderindex })) });
  if (u.pathname.endsWith("/folder/F1/list")) return Response.json({ lists: [] });
  return new Response("not found", { status: 404 });
};

let home: string;
let daemon: Daemon;
let project: Project;
const api = (path: string, init: RequestInit = {}) =>
  daemon.fetch(new Request(`http://factory.test${path}`, { ...init, headers: { authorization: `Bearer ${daemon.secret}`, "content-type": "application/json" } }));
const read = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
const post = (path: string, b: unknown = {}) => api(path, { method: "POST", body: JSON.stringify(b) });

beforeEach(async () => {
  statuses = new Map([
    ["a", "to do"],
    ["b", "to do"],
  ]);
  comments = new Map([["9", { card: "a", text: "someone's note" }]]);
  writes = [];
  tags = new Map();
  listOf = new Map();
  home = mkdtempSync(join(tmpdir(), "factory-snap-"));
  daemon = startDaemon(
    { home, port: 0, tokenSource: "cards-keychain", syncOverlapMs: 0 },
    { clickup: async () => connect("pk_test", fakeFetch as never), listen: false, loop: false },
  );
  project = await read<Project>(post("/projects", { name: "atlas", repoPath: home, settings: { clickup: { folderId: "F1" } } }));
});
afterEach(() => {
  daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

test("a restore undoes only the net change, asks about conflicts, and deletes factory's comment", async () => {
  const snap = await read<SnapshotTag>(post(`/projects/${project.id}/snapshots`, { name: "clean" }));
  expect(snap.seq).toBe(0);

  const cu = tracked(connect("pk_test", fakeFetch as never).api, daemon.db, { projectId: project.id });
  await cu.setStatus("a", "ai working");
  await cu.setStatus("a", "review");
  expect(await cu.setStatus("a", "review")).toBe(false);
  const comment = await cu.addComment("a", "PR link");
  await cu.updateComment("a", comment, "PR link, edited");
  await cu.setStatus("b", "ai working");
  // Someone moves b on after factory did.
  statuses.set("b", "blocked");
  expect(await read<unknown[]>(api(`/projects/${project.id}/footprints`))).toHaveLength(5);

  writes = [];
  const plan = await read<RestorePreview>(post(`/snapshots/${snap.id}/restore/plan`));
  expect(plan.footprints).toBe(5);
  const byId = Object.fromEntries(plan.checks.map((c) => [c.id, c]));
  expect(byId["status:a"]).toMatchObject({ state: "ok", to: "to do", expect: "review" });
  expect(byId[`delete:${comment}`]).toMatchObject({ state: "ok", expect: "PR link, edited" });
  expect(byId["status:b"]).toMatchObject({ state: "conflict", to: "to do", expect: "ai working", live: "blocked" });
  // Planning reads only.
  expect(writes).toEqual([]);

  // A job that isn't finished blocks the restore.
  const job = daemon.db.jobs.enqueue({ projectId: project.id, type: "tracker.move", maxAttempts: 3, dedupeKey: "x" })!;
  expect((await post(`/snapshots/${snap.id}/restore`)).status).toBe(409);
  daemon.db.jobs.setState(job.id, "cancelled");

  // Kept theirs: b stays blocked; a goes back and factory's comment goes, someone's note stays.
  const first = await read<RestoreResult>(post(`/snapshots/${snap.id}/restore`, { overwrite: [] }));
  expect(first).toMatchObject({ applied: expect.arrayContaining(["status:a", `delete:${comment}`]), skipped: ["status:b"], failed: [] });
  expect(writes.sort()).toEqual([`delete ${comment}`, "status a to do"]);
  expect(statuses.get("b")).toBe("blocked");
  expect([...comments.keys()]).toEqual(["9"]);

  // What was skipped is offered again; overwritten this time.
  const again = await read<RestorePreview>(post(`/snapshots/${snap.id}/restore/plan`));
  expect(again.checks.map((c) => [c.id, c.state])).toEqual([["status:b", "conflict"]]);
  const second = await read<RestoreResult>(post(`/snapshots/${snap.id}/restore`, { overwrite: ["status:b"] }));
  expect(second.applied).toEqual(["status:b"]);
  expect(statuses.get("b")).toBe("to do");
  expect(daemon.db.footprints.after(project.id, snap.seq)).toEqual([]);
});

test("snapshots can be made at any footprint and removed", async () => {
  const cu = tracked(connect("pk_test", fakeFetch as never).api, daemon.db, { projectId: project.id });
  await cu.setStatus("a", "ai working");
  const at = daemon.db.footprints.head(project.id);
  await cu.setStatus("a", "review");
  const s = await read<SnapshotTag>(post(`/projects/${project.id}/snapshots`, { name: "middle", seq: at }));
  expect(s.seq).toBe(at);
  expect((await post(`/projects/${project.id}/snapshots`, { name: " " })).status).toBe(400);
  const plan = await read<RestorePreview>(post(`/snapshots/${s.id}/restore/plan`));
  expect(plan.checks).toEqual([expect.objectContaining({ id: "status:a", to: "ai working", state: "ok" })]);
  expect((await api(`/snapshots/${s.id}`, { method: "DELETE" })).status).toBe(200);
  expect(await read<unknown[]>(api(`/projects/${project.id}/snapshots`))).toEqual([]);
});

test("a restore takes off a tag factory put on; one someone already took off needs no request", async () => {
  const snap = await read<SnapshotTag>(post(`/projects/${project.id}/snapshots`, { name: "clean" }));
  const cu = tracked(connect("pk_test", fakeFetch as never).api, daemon.db, { projectId: project.id });
  expect(await cu.addTag("a", "needs more info")).toBe(true);
  expect(await cu.addTag("a", "needs more info")).toBe(false);
  await cu.addTag("b", "needs more info");
  // Someone takes b's tag off by hand.
  tags.get("b")!.delete("needs more info");

  writes = [];
  const plan = await read<RestorePreview>(post(`/snapshots/${snap.id}/restore/plan`));
  const byId = Object.fromEntries(plan.checks.map((c) => [c.id, c]));
  expect(byId["tag:a:needs more info"]).toMatchObject({ kind: "tag", state: "ok", to: "off" });
  expect(byId["tag:b:needs more info"]).toMatchObject({ state: "done" });
  expect(await read<RestoreResult>(post(`/snapshots/${snap.id}/restore`, { overwrite: [] }))).toEqual({ applied: ["tag:a:needs more info"], skipped: [], gone: ["tag:b:needs more info"], failed: [] });
  expect(writes).toEqual(["tag - a needs more info"]);
  expect([...(tags.get("a") ?? [])]).toEqual([]);
});

test("a restore can keep to some kinds of footprint: comments only leaves the tags", async () => {
  const snap = await read<SnapshotTag>(post(`/projects/${project.id}/snapshots`, { name: "clean" }));
  const cu = tracked(connect("pk_test", fakeFetch as never).api, daemon.db, { projectId: project.id });
  await cu.addTag("a", "needs more info");
  await cu.addComment("a", "[factory] one");
  await cu.addComment("a", "[factory] two");
  const plan = await read<RestorePreview>(post(`/snapshots/${snap.id}/restore/plan`, { kinds: ["comment.create"] }));
  expect(plan.footprints).toBe(2);
  expect(plan.checks.map((c) => c.kind)).toEqual(["delete", "delete"]);
  writes = [];
  expect(await read<RestoreResult>(post(`/snapshots/${snap.id}/restore`, { overwrite: [], kinds: ["comment.create"] }))).toMatchObject({ applied: [expect.any(String), expect.any(String)] });
  expect(writes.filter((w) => w.startsWith("delete"))).toHaveLength(2);
  expect([...(tags.get("a") ?? [])]).toEqual(["needs more info"]);
  expect([...comments.values()].map((c) => c.text)).toEqual(["someone's note"]);
});

test("factory's rich-text comment is recorded as ClickUp writes its text, so a restore deletes it without a conflict", async () => {
  const snap = await read<SnapshotTag>(post(`/projects/${project.id}/snapshots`, { name: "clean" }));
  const cu = tracked(connect("pk_test", fakeFetch as never).api, daemon.db, { projectId: project.id });
  const id = await cu.addComment("a", needsInfoComment(["Which page?"]));
  expect(daemon.db.footprints.list(project.id, { limit: 5 })[0]!.after).toBe(comments.get(id)!.text);
  const plan = await read<RestorePreview>(post(`/snapshots/${snap.id}/restore/plan`));
  expect(plan.checks.map((c) => [c.kind, c.state])).toEqual([["delete", "ok"]]);
});

test("a list's cards to one status: only a list the project reads, a dry run first, then undone by its snapshot", async () => {
  statuses.set("c", "ready for ai");
  listOf.set("c", "L2");
  await api(`/projects/${project.id}/settings`, { method: "PATCH", body: JSON.stringify({ clickup: { listIds: ["L1"] } }) });
  const set = (list: string, b: object) => post(`/projects/${project.id}/lists/${list}/status`, b);

  // Another list of ClickUp, or a status the list hasn't: refused.
  expect((await set("L2", { to: "backlog", apply: true })).status).toBe(400);
  expect((await set("L1", { to: "done", apply: true })).status).toBe(400);
  expect(statuses.get("c")).toBe("ready for ai");

  const dry = await read<ListStatusResult>(set("L1", { to: "Backlog" }));
  expect(dry).toMatchObject({ to: "backlog", cards: 2, applied: false, snapshot: null });
  expect(dry.moves.map((m) => `${m.id}:${m.from}`)).toEqual(["a:to do", "b:to do"]);
  expect(writes).toEqual([]);

  const done = await read<ListStatusResult>(set("L1", { to: "backlog", apply: true }));
  expect(done).toMatchObject({ applied: true, failed: [], snapshot: { name: "before List L1 → backlog" } });
  expect(writes).toEqual(["status a backlog", "status b backlog"]);
  expect([statuses.get("a"), statuses.get("b"), statuses.get("c")]).toEqual(["backlog", "backlog", "ready for ai"]);

  expect((await read<RestoreResult>(post(`/snapshots/${done.snapshot!.id}/restore`))).applied).toHaveLength(2);
  expect([statuses.get("a"), statuses.get("b")]).toEqual(["to do", "to do"]);
});
