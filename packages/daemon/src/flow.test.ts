// Work creation end to end: a sync finds ready-for-ai cards, the dispatcher queues the job, the runner starts it
// through a fake launcher, "Claude" answers, and works appear. Also the retry with the errors, and the budget.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type AgentSpec, type Launcher, readExitCode } from "@factory/agent";
import { connect } from "@factory/clickup";
import type { Card, CardComment, Project, Work } from "@factory/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon.ts";

const task = (id: string, status: string, updated: number) => ({
  id,
  name: `Card ${id}`,
  url: `https://app.clickup.com/t/${id}`,
  tags: [] as { name: string }[],
  list: { id: "L1" },
  status: { status, type: "custom" },
  date_updated: String(updated),
  markdown_description: `Do ${id}.`,
  assignees: [{ username: "someone" }],
});
let tasks = [task("a", "ready for ai", 1_000), task("b", "ready for ai", 2_000), task("c", "to do", 3_000)];
// Status moves factory makes: [card id, status].
const moved: [string, string][] = [];
// Comments per card.
const comments = new Map<string, string[]>();
// The rich text of each comment posted that way, by `<card>:<index>`.
const commentBlocks = new Map<string, unknown[]>();
const fakeFetch = async (url: string, init?: RequestInit) => {
  const u = new URL(url);
  const tag = u.pathname.match(/\/task\/(\w+)\/tag\/([^/]+)$/);
  if (tag) {
    const t = tasks.find((x) => x.id === tag[1])!;
    const name = decodeURIComponent(tag[2]!);
    t.tags = init?.method === "DELETE" ? t.tags.filter((x) => x.name !== name) : [...t.tags.filter((x) => x.name !== name), { name }];
    t.date_updated = String(Number(t.date_updated) + 1);
    return Response.json({});
  }
  const comment = u.pathname.match(/\/task\/(\w+)\/comment$/);
  if (comment) {
    const list = comments.get(comment[1]!) ?? [];
    if (init?.method === "POST") {
      // Rich text: ClickUp keeps the blocks, and writes comment_text from their text.
      const body = JSON.parse(String(init.body)) as { comment_text?: string; comment?: { text?: string }[] };
      const text = body.comment_text ?? (body.comment ?? []).map((b) => b.text ?? "").join("").trimEnd();
      if (body.comment) commentBlocks.set(`${comment[1]}:${list.length}`, body.comment);
      comments.set(comment[1]!, [...list, text]);
      const t = tasks.find((x) => x.id === comment[1]);
      if (t) t.date_updated = String(Number(t.date_updated) + 1);
      return Response.json({ id: `c${list.length}` });
    }
    return Response.json({ comments: list.map((text, i) => ({ id: `c${i}`, comment_text: text, comment: commentBlocks.get(`${comment[1]}:${i}`), date: "1" })) });
  }
  if (init?.method === "PUT") {
    moved.push([u.pathname.split("/").at(-1)!, JSON.parse(String(init.body)).status]);
    return Response.json({});
  }
  const one = u.pathname.match(/\/task\/(\w+)$/);
  if (one) return Response.json(tasks.find((t) => t.id === one[1]));
  if (u.pathname.endsWith("/folder/F1/list")) return Response.json({ lists: [{ id: "L1" }] });
  if (u.pathname.endsWith("/list/L1/task")) return Response.json({ tasks });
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
// What "Claude" answers for a started run.
const answer = (spec: AgentSpec, output: unknown, exitCode = 0) => {
  writeFileSync(join(spec.dir, "events.jsonl"), `${JSON.stringify({ type: "result", is_error: false, result: "", structured_output: output, total_cost_usd: 0.002 })}\n`);
  writeFileSync(join(spec.dir, "exit_code"), String(exitCode));
};
const good = {
  version: 1,
  works: [{ key: "w1", title: "Do a", summary: "Does a.", rationale: "One card.", cards: [{ id: "a", part: null }] }],
  ignored: [],
  needs_human: [{ card_ids: ["b"], question: "Which page?" }],
};

let home: string;
let daemon: Daemon;
const api = (path: string, init: RequestInit = {}) =>
  daemon.fetch(new Request(`http://factory.test${path}`, { ...init, headers: { authorization: `Bearer ${daemon.secret}`, "content-type": "application/json" } }));
const read = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
const settle = () => Bun.sleep(30);

beforeEach(() => {
  tasks = [task("a", "ready for ai", 1_000), task("b", "ready for ai", 2_000), task("c", "to do", 3_000)];
  started.length = 0;
  moved.length = 0;
  comments.clear();
  commentBlocks.clear();
  home = mkdtempSync(join(tmpdir(), "factory-flow-"));
  daemon = startDaemon(
    { home, port: 0, tokenSource: "cards-keychain", syncOverlapMs: 0 },
    { clickup: async () => connect("pk_test", fakeFetch), listen: false, loop: false, launcher },
  );
});
afterEach(() => {
  daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

async function project(triage: string[] = []): Promise<Project> {
  const p = await read<Project>(
    api("/projects", {
      method: "POST",
      body: JSON.stringify({ name: "atlas", repoPath: home, settings: { clickup: { folderId: "F1" }, statuses: { "ready for ai": "ready for ai" }, triage: { statuses: triage } } }),
    }),
  );
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  await settle();
  return p;
}

test("a sync with ready cards runs work creation once, and its answer becomes works and triage", async () => {
  const p = await project();
  expect(started).toHaveLength(1);
  const spec = started[0]!;
  expect(spec.prompt).toContain('<card id="a">');
  expect(spec.prompt).toContain('<card id="b">');
  expect(spec.prompt).not.toContain('<card id="c">');
  // People on a card aren't sent.
  expect(spec.prompt).not.toContain("someone");
  expect(spec.claude.tools).toBe("");
  expect(JSON.parse(spec.claude.jsonSchema!).type).toBe("object");

  // Another sync of the same cards doesn't queue a second job.
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  await settle();
  expect(started).toHaveLength(1);

  answer(spec, good);
  daemon.tick();
  await settle();
  const works = await read<Work[]>(api(`/projects/${p.id}/works`));
  expect(works).toHaveLength(1);
  expect(works[0]).toMatchObject({ number: 1, title: "Do a", status: "pending", cards: [{ cardId: "a", part: null }] });
  const cards = await read<Card[]>(api(`/projects/${p.id}/cards`));
  expect(cards.find((c) => c.id === "a")!.workNumber).toBe(1);
  expect(cards.find((c) => c.id === "b")).toMatchObject({ triage: "needs_human", triageNote: "Which page?" });
  const jobs = await read<{ type: string; state: string; runs: { outcome: string; costUsd: number }[] }[]>(api(`/projects/${p.id}/jobs`));
  expect(jobs.find((j) => j.type === "work-creation")).toMatchObject({ state: "succeeded", runs: [{ outcome: "succeeded", costUsd: 0.002 }] });

  // The card lacking information is tagged, with a comment from factory saying what's missing.
  expect(jobs.find((j) => j.type === "tracker.needs-info")).toMatchObject({ state: "succeeded" });
  expect(tasks.find((t) => t.id === "b")!.tags).toEqual([{ name: "needs more info" }]);
  expect(comments.get("b")).toHaveLength(1);
  expect(comments.get("b")![0]).toStartWith("[factory]");
  expect(comments.get("b")![0]).toContain("Which page?");
  // Posted as rich text: "[factory]" and what to do bold, the question a list item.
  expect(commentBlocks.get("b:0")).toEqual(
    expect.arrayContaining([
      { text: "[factory]", attributes: { bold: true } },
      { text: "Which page?" },
      { text: "\n", attributes: { list: { list: "bullet" } } },
      { text: "Add it to the card", attributes: { bold: true } },
    ]),
  );
  // The comments route reads it back with its formatting.
  const read1 = await read<CardComment[]>(api(`/projects/${p.id}/cards/b/comments`));
  expect(read1[0]!.lines[0]!.spans[0]).toEqual({ text: "[factory]", bold: true });
  expect(read1[0]!.lines[1]).toEqual({ spans: [{ text: "Which page?" }], list: "bullet" });
  // A sync or regroup after it doesn't post it again (matched by its parts, not ClickUp's exact text).
  expect(comments.has("a")).toBe(false);

  // Nothing left to group: no new job. A regroup includes the triaged card.
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  await settle();
  expect(started).toHaveLength(1);
  expect((await api(`/projects/${p.id}/regroup`, { method: "POST" })).status).toBe(202);
  await settle();
  expect(started).toHaveLength(2);
  expect(started[1]!.prompt).toContain('<card id="b">');
  expect(started[1]!.prompt).toContain("WO-1 “Do a”");

  // This time b goes into a work: the tag comes off; the comment stays.
  answer(started[1]!, { version: 1, works: [{ key: "w2", title: "Do b", summary: "Does b.", rationale: "", cards: [{ id: "b", part: null }] }], ignored: [], needs_human: [] });
  daemon.tick();
  await settle();
  expect(tasks.find((t) => t.id === "b")!.tags).toEqual([]);
  expect(comments.get("b")).toHaveLength(1);
});

test("with the needs-info tag set to empty, a card lacking information gets no tag and no comment", async () => {
  const p = await project();
  await api(`/projects/${p.id}/settings`, { method: "PATCH", body: JSON.stringify({ triage: { statuses: [], needsInfoTag: "" } }) });
  answer(started[0]!, good);
  daemon.tick();
  await settle();
  const jobs = await read<{ type: string }[]>(api(`/projects/${p.id}/jobs`));
  expect(jobs.map((j) => j.type)).not.toContain("tracker.needs-info");
  expect(tasks.find((t) => t.id === "b")!.tags).toEqual([]);
  expect(comments.size).toBe(0);
});

test("a bad answer is retried with its problems; after the budget the job fails", async () => {
  const p = await project();
  answer(started[0]!, { ...good, needs_human: [] });
  daemon.tick();
  await settle();
  let [job] = await read<{ id: string; state: string; lastError: string }[]>(api(`/projects/${p.id}/jobs`));
  expect(job!.state).toBe("waiting");
  expect(job!.lastError).toContain("card b is missing");

  // The retry timer comes due.
  daemon.db.sqlite.run("UPDATE timers SET fire_at = 0");
  daemon.tick();
  await settle();
  expect(started).toHaveLength(2);
  expect(started[1]!.prompt).toContain("Your last answer had problems");
  expect(started[1]!.prompt).toContain("card b is missing");

  answer(started[1]!, "nonsense", 1);
  daemon.tick();
  await settle();
  [job] = await read<{ id: string; state: string; lastError: string }[]>(api(`/projects/${p.id}/jobs`));
  expect(job!.state).toBe("failed");
  expect(await read<Work[]>(api(`/projects/${p.id}/works`))).toEqual([]);

  // A retry asked for gets a fresh budget.
  expect((await api(`/jobs/${job!.id}/retry`, { method: "POST" })).status).toBe(202);
  await settle();
  expect(started).toHaveLength(3);
});

test("a run whose session vanished is lost and retried", async () => {
  const p = await project();
  launcher.state = () => ({ state: "lost" });
  daemon.tick();
  await settle();
  const [job] = await read<{ state: string; runs: { outcome: string }[] }[]>(api(`/projects/${p.id}/jobs`));
  expect(job).toMatchObject({ state: "waiting", runs: [{ outcome: "lost" }] });
  launcher.state = (dir) => {
    const code = readExitCode(dir);
    return code === null ? { state: "running" } : { state: "exited", exitCode: code };
  };
});

test("cards in a triage status are grouped too, and those put in a work move to ready for ai", async () => {
  const p = await project(["To Do"]);
  expect(started).toHaveLength(1);
  const spec = started[0]!;
  expect(spec.prompt).toContain('<card id="c">');
  answer(spec, {
    version: 1,
    works: [
      { key: "w1", title: "Do c", summary: "Does c.", rationale: "From triage.", cards: [{ id: "c", part: null }] },
      { key: "w2", title: "Do a", summary: "Does a.", rationale: "Moved by hand.", cards: [{ id: "a", part: null }] },
    ],
    ignored: [{ card_id: "b", reason: "Not code." }],
    needs_human: [],
  });
  for (let i = 0; i < 4; i++) {
    daemon.tick();
    await settle();
  }
  expect(await read<Work[]>(api(`/projects/${p.id}/works`))).toHaveLength(2);
  // Only the triage card moves; the one already in ready for ai and the ignored one stay.
  expect(moved).toEqual([["c", "ready for ai"]]);
  const jobs = await read<{ type: string; state: string }[]>(api(`/projects/${p.id}/jobs`));
  expect(jobs.filter((j) => j.type === "tracker.move")).toEqual([expect.objectContaining({ state: "succeeded" })]);
});

test("a run's end is on the jobs list as its summary, and a card's comments come newest first", async () => {
  const p = await project();
  answer(started[0]!, good);
  daemon.tick();
  await settle();
  const jobs = await read<{ type: string; runs: { summary: Record<string, unknown> }[] }[]>(api(`/projects/${p.id}/jobs`));
  expect(jobs.find((j) => j.type === "work-creation")!.runs[0]!.summary).toEqual({ works: 1, ignored: 0, needsHuman: 1 });

  comments.set("a", ["first", "second"]);
  const got = await read<{ author: string; text: string; date: number }[]>(api(`/projects/${p.id}/cards/b/comments`));
  expect(got).toHaveLength(1);
  expect(got[0]!.text).toStartWith("[factory]");
  expect((await api(`/projects/${p.id}/cards/nope/comments`)).status).toBe(404);
});

test("the needs-info tag and comment don't get the card grouped again on the next sync", async () => {
  const p = await project();
  answer(started[0]!, good);
  daemon.tick();
  await settle();
  // The fake bumps b's date_updated as ClickUp does on a tag or comment.
  expect(tasks.find((t) => t.id === "b")!.tags).toEqual([{ name: "needs more info" }]);
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  await settle();
  expect(started).toHaveLength(1);
  expect(comments.get("b")).toHaveLength(1);
  // Someone edits the card: it's grouped again.
  tasks = tasks.map((t) => (t.id === "b" ? { ...t, date_updated: String(Number(t.date_updated) + 1000) } : t));
  await api(`/projects/${p.id}/sync`, { method: "POST" });
  await settle();
  expect(started).toHaveLength(2);
});

test("a run's prompt and system prompt are served as Claude was given them; none for files that aren't there", async () => {
  await project();
  const spec = started[0]!;
  const runId = spec.dir.split("/").at(-1)!;
  expect(await read(api(`/runs/${runId}/prompt`))).toEqual({ prompt: null, system: null });
  // As the launcher writes them.
  writeFileSync(join(spec.dir, "prompt.md"), spec.prompt);
  writeFileSync(join(spec.dir, "system.md"), spec.systemPrompt);
  const got = await read<{ prompt: string; system: string }>(api(`/runs/${runId}/prompt`));
  expect(got.prompt).toContain('<card id="a">');
  expect(got.system).toBe(spec.systemPrompt);
  expect((await api("/runs/nope/prompt")).status).toBe(404);
});
