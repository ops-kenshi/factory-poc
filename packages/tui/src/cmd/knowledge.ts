// `<alias> cmd knowledge …` and `snapshot …`.
import type { KnowledgeChange, KnowledgeEntry, KnowledgeList, KnowledgeRestoreStep, RestoreCheck, RestorePreview, RestoreResult, SnapshotTag } from "@factory/core";
import { byId, type Command, type Ctx, done, Failed, short, table, type Thing, UsageError, when } from "./kit.ts";

const SLOW_MS = 120_000;
const CONTENT = ["title=", "summary=", "body=", "body-file=", "jobs=", "why="];

const scopeOf = async (c: Ctx) => (c.flag("global") ? "global" : (await c.project()).id);
const read = async (c: Ctx) => c.client.get<KnowledgeList>(`/knowledge?project=${(await c.project()).id}`);
const entry = async (c: Ctx) => byId((await read(c)).entries, c.at[0]!, "entry");
const scopeName = (e: { projectId: string | null }) => (e.projectId ? "project" : "global");

async function fields(c: Ctx): Promise<Record<string, unknown>> {
  const jobs = c.value("jobs");
  return {
    title: c.value("title"),
    summary: c.value("summary"),
    body: await c.text("body"),
    jobs: jobs === undefined ? undefined : jobs.split(",").map((j) => j.trim()).filter(Boolean),
    reason: c.value("why"),
  };
}

const patch = (says: string, did: string, change: Record<string, unknown>): Command => ({
  args: "<id>",
  says,
  options: ["why="],
  async run(c) {
    const e = await entry(c);
    const after = await c.client.patch<KnowledgeEntry>(`/knowledge/${e.id}`, { ...change, reason: c.value("why") });
    return done(`${did}: ${after.title}`, after);
  },
});

// A waiting change by its number (as the lists show it) or its id.
async function change(c: Ctx): Promise<KnowledgeChange> {
  const { proposed } = await read(c);
  return proposed.find((p) => String(p.seq) === c.at[0]) ?? byId(proposed, c.at[0]!, "waiting change");
}

const decide = (says: string, step: "approve" | "reject", did: string): Command => ({
  args: "<change>",
  says,
  async run(c) {
    const p = await change(c);
    return done(`${did}: ${p.after.title}`, await c.client.post(`/knowledge/changes/${p.id}/${step}`));
  },
});

export const knowledge: Thing = {
  list: {
    says: "the project's entries, global ones and presets, and what waits for approval",
    options: ["archived"],
    async run(c) {
      const k = await read(c);
      const entries = k.entries.filter((e) => e.archived === c.flag("archived"));
      const waiting = k.proposed.length ? `\n\nWaiting for approval\n${table(k.proposed.map((p) => [String(p.seq), p.action, p.after.title, p.reason]))}` : "";
      return { data: { entries, proposed: k.proposed }, text: table(entries.map((e) => [short(e.id), scopeName(e), e.kind, e.preset ? "preset" : e.pinned ? "pinned" : "-", e.title]), "No entries") + waiting };
    },
  },
  show: {
    args: "<id>",
    says: "one entry in full",
    async run(c) {
      const e = await entry(c);
      const head = [scopeName(e), e.kind, ...(e.pinned ? ["pinned"] : []), ...(e.archived ? ["archived"] : []), `for ${e.jobs.join(", ") || "every job that does the work"}`, `given to ${e.usage.given} runs`];
      return { data: e, text: [e.title, head.join(" · "), e.summary, "", e.body].join("\n") };
    },
  },
  add: {
    says: "a new entry; --kind context, script or limitation",
    options: ["kind=", "global", ...CONTENT],
    async run(c) {
      const kind = c.value("kind") ?? "context";
      const scope = kind === "limitation" ? "global" : await scopeOf(c);
      const e = await c.client.post<KnowledgeEntry>("/knowledge", { scope, kind, ...(await fields(c)) });
      return done(`Added ${short(e.id)}: ${e.title}`, e);
    },
  },
  edit: {
    args: "<id>",
    says: "change parts of an entry",
    options: CONTENT,
    async run(c) {
      const f = await fields(c);
      if (!Object.entries(f).some(([k, v]) => k !== "reason" && v !== undefined)) throw new UsageError("Say what to change: --title, --summary, --body or --jobs");
      const e = await c.client.patch<KnowledgeEntry>(`/knowledge/${(await entry(c)).id}`, f);
      return done(`Changed: ${e.title}`, e);
    },
  },
  archive: patch("take it out of use (nothing is deleted)", "Archived", { archived: true }),
  "bring-back": patch("use an archived entry again", "Brought back", { archived: false }),
  pin: patch("keep learn and prune off it", "Pinned", { pinned: true }),
  unpin: patch("let learn and prune change it", "Unpinned", { pinned: false }),
  approve: decide("apply a waiting change", "approve", "Approved"),
  reject: decide("turn a waiting change down", "reject", "Rejected"),
  history: {
    says: "the changes, newest first",
    options: ["global", "limit="],
    async run(c) {
      const list = await c.client.get<KnowledgeChange[]>(`/knowledge/changes?scope=${await scopeOf(c)}&limit=${c.number("limit", 30)}`);
      return { data: list, text: table(list.map((x) => [String(x.seq), when(x.at), x.actor, x.action, x.state, x.after.title, x.reason]), "No changes yet") };
    },
  },
  restore: {
    args: "<change>",
    says: "put everything back as it was after that change number",
    options: ["global", "dry-run"],
    async run(c) {
      const seq = Number(c.at[0]);
      if (!Number.isInteger(seq)) throw new UsageError("It needs a change's number, from `knowledge history`");
      const body = { scope: await scopeOf(c), seq };
      const plan = await c.client.post<KnowledgeRestoreStep[]>("/knowledge/restore/plan", body);
      const text = table(plan.map((s) => [short(s.entryId), s.to.archived && !s.from.archived ? "archived" : "changed back", s.to.title]), "Nothing to change");
      if (!c.flag("dry-run") && plan.length) await c.client.post("/knowledge/restore", body);
      return { data: plan, text };
    },
  },
  prune: {
    says: "clear what's redundant, with a Claude run",
    options: ["global"],
    async run(c) {
      await c.client.post("/knowledge/prune", { scope: await scopeOf(c) });
      return done("Pruning");
    },
  },
};

const snapshots = async (c: Ctx) => c.client.get<SnapshotTag[]>(`/projects/${(await c.project()).id}/snapshots`);
const pickSnapshot = async (c: Ctx): Promise<SnapshotTag> => {
  const all = await snapshots(c);
  const named = all.filter((s) => s.name === c.at[0]);
  if (named.length > 1) throw new Failed(`${named.length} snapshots have that name: give the id`);
  return named[0] ?? byId(all, c.at[0]!, "snapshot");
};
const says = (k: RestoreCheck) =>
  k.kind === "status" ? `status → ${k.to}` : k.kind === "delete" ? "delete factory's comment" : k.kind === "text" ? "comment → its earlier text" : `tag ${k.tag} → ${k.to}`;

export const snapshot: Thing = {
  list: {
    says: "points to put ClickUp back to",
    async run(c) {
      const all = await snapshots(c);
      return { data: all, text: table(all.map((s) => [short(s.id), when(s.createdAt), s.auto ? "automatic" : "-", s.name]), "No snapshots") };
    },
  },
  tag: {
    args: "<name>",
    says: "a snapshot of where ClickUp is now",
    async run(c) {
      const s = await c.client.post<SnapshotTag>(`/projects/${(await c.project()).id}/snapshots`, { name: c.at[0] });
      return done(`Tagged ${short(s.id)}: ${s.name}`, s);
    },
  },
  delete: {
    args: "<id|name>",
    says: "forget a snapshot; ClickUp stays as it is",
    async run(c) {
      const s = await pickSnapshot(c);
      await c.client.del(`/snapshots/${s.id}`);
      return done(`Deleted: ${s.name}`);
    },
  },
  restore: {
    args: "<id|name>",
    says: "what it would undo on ClickUp; --yes does it (changed by others since: left alone without --overwrite)",
    options: ["yes", "overwrite"],
    async run(c) {
      const s = await pickSnapshot(c);
      const p = await c.client.post<RestorePreview>(`/snapshots/${s.id}/restore/plan`, {}, SLOW_MS);
      const plan = table(p.checks.map((k) => [k.cardId, k.state, says(k)]), "Nothing to undo");
      if (!c.flag("yes")) return { data: p, text: `${plan}${p.checks.length ? "\n\nNothing was changed. Add --yes to do it." : ""}` };
      const overwrite = c.flag("overwrite") ? p.checks.filter((k) => k.state === "conflict").map((k) => k.id) : [];
      const r = await c.client.post<RestoreResult>(`/snapshots/${s.id}/restore`, { overwrite }, SLOW_MS);
      const text = [`${r.applied.length} undone, ${r.skipped.length} left alone, ${r.gone.length} gone, ${r.failed.length} failed`, ...r.failed.map((f) => `  ${f.id}: ${f.error}`)].join("\n");
      return { data: r, text, code: r.failed.length ? 1 : 0 };
    },
  },
};
