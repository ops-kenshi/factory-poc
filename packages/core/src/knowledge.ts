// The knowledge store (docs/KNOWLEDGE.md): what factory has learned, kept to make later runs better. Entries are global
// or a project's; every change to one is a row of an append-only history. Here: the types, what the learn and prune
// runs may answer (with the checks a JSON schema can't express), and the parts that only compute.
import { z } from "zod";
import { AGENT_JOBS, type AgentJob, type Settings } from "./settings.ts";

export const KNOWLEDGE_KINDS = ["context", "script", "limitation"] as const;
// setting: a project setting factory may change (SETTING_KEYS). Only ever a change in the history, never an entry: its
// value lives in the project's settings.
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number] | "setting";

// The jobs that do the work itself. An entry that names no job is for all of these; learn and prune only get entries
// that name them.
export const WORK_JOBS = ["work-creation", "planning", "development", "testing"] as const satisfies AgentJob[];

// The part of an entry its history keeps.
export interface KnowledgeContent {
  // context: told to agents. script: agents can run it. limitation: something factory itself lacks (global only, never
  // given to agents).
  kind: KnowledgeKind;
  title: string;
  // One line: when it applies, or what the script does.
  summary: string;
  body: string;
  // Empty: every job in WORK_JOBS.
  jobs: AgentJob[];
  // Learn and prune leave a pinned entry alone.
  pinned: boolean;
  archived: boolean;
}

export type KnowledgeActor = "user" | "learn" | "prune";

export interface KnowledgeEntry extends KnowledgeContent {
  id: string;
  // null: global.
  projectId: string | null;
  createdBy: KnowledgeActor;
  // How many more works reported it.
  seen: number;
  createdAt: number;
  updatedAt: number;
  // When the pruner last looked at it in full.
  reviewedAt: number | null;
  // One of packages/daemon/prompts: shown with the rest, changed only in the repo.
  preset?: true;
}

export interface KnowledgeUsage {
  // Runs it was given to, and runs that called it (scripts).
  given: number;
  called: number;
  lastGivenAt: number | null;
}

export type KnowledgeAction = "add" | "edit" | "archive" | "bring-back" | "pin" | "unpin" | "restore";

export interface KnowledgeChange {
  seq: number;
  id: string;
  entryId: string;
  projectId: string | null;
  action: KnowledgeAction;
  actor: KnowledgeActor;
  reason: string;
  before: KnowledgeContent | null;
  after: KnowledgeContent;
  // proposed: waits for you, has no effect. approved: it was proposed, and an applied change followed.
  state: "applied" | "proposed" | "approved" | "rejected";
  workId: string | null;
  runId: string | null;
  at: number;
}

// A change not written yet. `entryId` null: a new entry.
export interface KnowledgeDraft {
  entryId: string | null;
  projectId: string | null;
  action: KnowledgeAction;
  before: KnowledgeContent | null;
  after: KnowledgeContent;
  reason: string;
  proposed: boolean;
}

// GET /runs/:id/learned: what a learn run changed, each as it stands now (a proposal you approved shows once, as
// approved), and the entries it confirmed.
export interface RunLearned {
  changes: KnowledgeChange[];
  confirmed: { id: string; title: string }[];
}

// GET /knowledge?project=
export interface KnowledgeList {
  entries: (KnowledgeEntry & { usage: KnowledgeUsage })[];
  proposed: KnowledgeChange[];
}

export const contentOf = (e: KnowledgeContent): KnowledgeContent => ({
  kind: e.kind,
  title: e.title,
  summary: e.summary,
  body: e.body,
  jobs: [...e.jobs],
  pinned: e.pinned,
  archived: e.archived,
});
export const sameContent = (a: KnowledgeContent | null, b: KnowledgeContent | null) =>
  a === b || (!!a && !!b && JSON.stringify(contentOf(a)) === JSON.stringify(contentOf(b)));

// ---------- settings ----------

// The project settings factory may change. Each runs or copies something on this machine, so a change waits for you.
export const SETTING_KEYS = ["worktree.setup", "worktree.teardown", "worktree.copy", "agent.testCommand"] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];
const SETTING_PREFIX = "setting:";
export const settingEntryId = (key: SettingKey) => `${SETTING_PREFIX}${key}`;
export const settingKeyOf = (entryId: string): SettingKey | null => SETTING_KEYS.find((k) => settingEntryId(k) === entryId) ?? null;

// A setting's value as text: the copy list is one glob per line.
export function settingValue(s: Settings, key: SettingKey): string {
  switch (key) {
    case "worktree.setup":
      return s.worktree.setup;
    case "worktree.teardown":
      return s.worktree.teardown;
    case "worktree.copy":
      return s.worktree.copy.join("\n");
    case "agent.testCommand":
      return s.agent.testCommand;
  }
}

export function withSetting(s: Settings, key: SettingKey, value: string): Settings {
  const next = structuredClone(s);
  if (key === "worktree.setup") next.worktree.setup = value;
  else if (key === "worktree.teardown") next.worktree.teardown = value;
  else if (key === "worktree.copy") next.worktree.copy = value.split("\n").map((l) => l.trim()).filter(Boolean);
  else next.agent.testCommand = value;
  return next;
}

export const settingContent = (key: SettingKey, value: string): KnowledgeContent => ({ kind: "setting", title: key, summary: "", body: value, jobs: [], pinned: false, archived: false });

// ---------- limits and checks ----------

export const KNOWLEDGE_LIMITS = { title: 100, summary: 200, body: 2_000, script: 8_000, changes: 5 } as const;

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[\w-]{20,}|pk_\d+_[A-Z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\w-]{10,})/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/$]+@/gi,
  // A name that says secret, with a literal value that has a digit in it (not $VAR or <placeholder>).
  /\b[\w-]*(?:password|passwd|secret|token|api[_-]?key)["']?\s*[:=]\s*["']?(?=[^\s"'$<{(]*\d)[^\s"'$<{(]{8,}/gi,
];
export const hasSecret = (text: string) => SECRETS.some((r) => text.search(r) >= 0);
export const redactSecrets = (text: string) => SECRETS.reduce((t, r) => t.replace(r, "[redacted]"), text);

// Characters that don't show (control, zero-width, text direction), so what you read is all there is.
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

// What's wrong with an entry's content, whoever wrote it.
export function contentProblems(c: KnowledgeContent, projectId: string | null): string[] {
  const out: string[] = [];
  const max = c.kind === "script" ? KNOWLEDGE_LIMITS.script : KNOWLEDGE_LIMITS.body;
  if (!c.title.trim()) out.push("it needs a title");
  if (/[\n\r]/.test(c.title) || /[\n\r]/.test(c.summary)) out.push("the title and the summary are one line each");
  if (!c.body.trim() && c.kind !== "setting") out.push("it needs a body");
  if (c.title.length > KNOWLEDGE_LIMITS.title) out.push(`the title is over ${KNOWLEDGE_LIMITS.title} characters`);
  if (c.summary.length > KNOWLEDGE_LIMITS.summary) out.push(`the summary is over ${KNOWLEDGE_LIMITS.summary} characters`);
  if (c.body.length > max) out.push(`the body is over ${max} characters`);
  if (c.kind === "limitation" && projectId !== null) out.push("a limitation is always global");
  if (c.kind === "script" && !c.body.startsWith("#!")) out.push("a script starts with its #! line");
  if (UNSEEN.test(`${c.title}${c.summary}${c.body}`)) out.push("it has characters that don't show");
  if (hasSecret(`${c.title}\n${c.summary}\n${c.body}`)) out.push("it looks like it holds a secret");
  return out;
}

// ---------- history ----------

// Each entry's content right after the change `seq` (those that existed then).
export function stateAt(changes: KnowledgeChange[], seq: number): Map<string, KnowledgeContent> {
  const out = new Map<string, KnowledgeContent>();
  for (const c of [...changes].sort((a, b) => a.seq - b.seq)) if (c.state === "applied" && c.seq <= seq) out.set(c.entryId, c.after);
  return out;
}

export interface KnowledgeRestoreStep {
  entryId: string;
  from: KnowledgeContent;
  to: KnowledgeContent;
}

// What puts every entry back as it was at `seq`. `changes`: one scope's whole history. An entry that didn't exist then
// is archived, as nothing is deleted.
export function planKnowledgeRestore(changes: KnowledgeChange[], seq: number): KnowledgeRestoreStep[] {
  const then = stateAt(changes, seq);
  // A setting always had a value: before its first change, the one that change replaced.
  for (const c of [...changes].sort((a, b) => a.seq - b.seq)) if (c.state === "applied" && c.after.kind === "setting" && c.before && !then.has(c.entryId)) then.set(c.entryId, c.before);
  return [...stateAt(changes, Number.POSITIVE_INFINITY)].flatMap(([entryId, from]) => {
    const to = then.get(entryId) ?? { ...from, archived: true };
    return sameContent(from, to) ? [] : [{ entryId, from, to }];
  });
}

// ---------- giving it to runs ----------

export const RUN_CAP = 8_000;

const isFor = (e: KnowledgeContent, job: AgentJob) => (e.jobs.length ? e.jobs.includes(job) : (WORK_JOBS as readonly AgentJob[]).includes(job));
// Only these runs have Bash, so only they are given scripts (daemon/src/stages.ts).
const SCRIPT_JOBS: readonly AgentJob[] = ["development", "testing"];

// The steps whose agents an entry reaches, as selectForRun and the presets give them: none when it's archived, a preset
// its own step, a script the steps with Bash. A limitation reaches the steps it names like context does, so they plan
// around what factory can't do.
export function givenTo(e: KnowledgeContent & { preset?: boolean }): AgentJob[] {
  if (e.archived || e.kind === "setting") return [];
  if (e.preset) return AGENT_JOBS.filter((j) => e.jobs.includes(j));
  return AGENT_JOBS.filter((j) => isFor(e, j) && (e.kind !== "script" || SCRIPT_JOBS.includes(j)));
}

// What a run of `job` gets: pinned entries first, then the project's before global ones, then the newest. Context that
// doesn't fit `cap` is in `more`.
export function selectForRun(entries: KnowledgeEntry[], o: { job: AgentJob; projectId: string; cap?: number }) {
  const mine = entries
    .filter((e) => !e.preset && !e.archived && (e.projectId === null || e.projectId === o.projectId) && isFor(e, o.job))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(a.projectId === null) - Number(b.projectId === null) || b.updatedAt - a.updatedAt);
  let room = o.cap ?? RUN_CAP;
  const context: KnowledgeEntry[] = [];
  const more: KnowledgeEntry[] = [];
  // Limitations first: what factory can't do decides what a step may plan or try at all.
  for (const e of [...mine.filter((x) => x.kind === "limitation"), ...mine.filter((x) => x.kind === "context")]) {
    const size = e.title.length + e.summary.length + e.body.length;
    if (size <= room) {
      context.push(e);
      room -= size;
    } else more.push(e);
  }
  return { context, more, scripts: mine.filter((e) => e.kind === "script") };
}

// ---------- learn ----------

const line = (max: number) => z.string().min(1).max(max);
const text = { title: line(KNOWLEDGE_LIMITS.title), summary: line(KNOWLEDGE_LIMITS.summary), body: line(KNOWLEDGE_LIMITS.script), reason: line(400) };

export const learnSchema = z.strictObject({
  version: z.literal(1),
  add: z.array(z.strictObject({ scope: z.enum(["global", "project"]), kind: z.enum(KNOWLEDGE_KINDS), jobs: z.array(z.enum(WORK_JOBS)), ...text })),
  edit: z.array(z.strictObject({ id: z.string().min(1), ...text })),
  // Existing entries this work showed again.
  confirm: z.array(z.string().min(1)),
  // The whole new value of a project setting.
  settings: z.array(z.strictObject({ key: z.enum(SETTING_KEYS), value: z.string().max(KNOWLEDGE_LIMITS.body), reason: text.reason })),
});
export type LearnAnswer = z.infer<typeof learnSchema>;

export const pruneSchema = z.strictObject({
  version: z.literal(1),
  archive: z.array(z.strictObject({ id: z.string().min(1), reason: text.reason })),
  merge: z.array(z.strictObject({ ids: z.array(z.string().min(1)).min(2), ...text })),
  edit: z.array(z.strictObject({ id: z.string().min(1), ...text })),
});
export type PruneAnswer = z.infer<typeof pruneSchema>;

// For claude's --json-schema, as in works.ts: draft-7, no "$schema".
const forClaude = (s: z.ZodType): Record<string, unknown> => {
  const { $schema: _, ...schema } = z.toJSONSchema(s, { target: "draft-7" });
  return schema;
};
export const learnJsonSchema = () => forClaude(learnSchema);
export const pruneJsonSchema = () => forClaude(pruneSchema);

type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };
const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "output"}: ${i.message}`);
const titleKey = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// An entry's content with the text a run rewrote.
const reworded = (e: KnowledgeEntry, t: { title: string; summary: string; body: string }): KnowledgeContent => ({ ...contentOf(e), title: t.title, summary: t.summary, body: t.body });

// Checks a learn answer. `entries`: the active ones of this project and the global ones; `full`: those it was shown
// whole, the only ones it can edit. `decided`: what waits for you or was turned down, which isn't proposed again.
export function validateLearn(output: unknown, o: { entries: KnowledgeEntry[]; full: string[]; projectId: string; settings: Settings; decided: KnowledgeChange[] }): Checked<LearnAnswer> {
  const parsed = learnSchema.safeParse(output);
  if (!parsed.success) return { ok: false, errors: issues(parsed.error) };
  const v = parsed.data;
  const errors: string[] = [];
  const byId = new Map(o.entries.map((e) => [e.id, e]));
  const total = v.add.length + v.edit.length + v.confirm.length + v.settings.length;
  if (total > KNOWLEDGE_LIMITS.changes) errors.push(`${total} changes: at most ${KNOWLEDGE_LIMITS.changes}, so keep only what's worth most`);
  const titles = new Map(o.entries.map((e) => [titleKey(e.title), e.id]));
  const decided = new Map(o.decided.filter((c) => c.action === "add").map((c) => [titleKey(c.after.title), c.state]));
  for (const a of v.add) {
    const projectId = a.scope === "global" ? null : o.projectId;
    for (const p of contentProblems({ ...a, pinned: false, archived: false }, projectId)) errors.push(`add “${a.title}”: ${p}`);
    const same = titles.get(titleKey(a.title));
    if (same) errors.push(`add “${a.title}”: ${same} has that title already; confirm or edit it`);
    const was = decided.get(titleKey(a.title));
    if (was) errors.push(`add “${a.title}”: it was ${was} already`);
    titles.set(titleKey(a.title), "another added entry");
  }
  const used = new Set<string>();
  for (const id of [...v.edit.map((e) => e.id), ...v.confirm]) {
    if (!byId.has(id)) errors.push(`${id}: no such entry`);
    if (used.has(id)) errors.push(`${id}: listed twice`);
    used.add(id);
  }
  for (const c of v.edit) {
    const e = byId.get(c.id);
    if (!e) continue;
    if (e.pinned) errors.push(`edit ${c.id}: it's pinned`);
    if (!o.full.includes(c.id)) errors.push(`edit ${c.id}: you weren't shown its body`);
    for (const p of contentProblems(reworded(e, c), e.projectId)) errors.push(`edit ${c.id}: ${p}`);
  }
  const keys = new Set<string>();
  for (const s of v.settings) {
    if (keys.has(s.key)) errors.push(`setting ${s.key}: listed twice`);
    keys.add(s.key);
    if (s.value === settingValue(o.settings, s.key)) errors.push(`setting ${s.key}: that's its value already`);
    const was = o.decided.find((c) => c.entryId === settingEntryId(s.key) && c.after.body === s.value);
    if (was) errors.push(`setting ${s.key}: that value was ${was.state} already`);
    for (const p of contentProblems(settingContent(s.key, s.value), o.projectId)) errors.push(`setting ${s.key}: ${p}`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: v };
}

// Scripts wait for you; the rest applies at once.
const rewrite = (e: KnowledgeEntry, t: { title: string; summary: string; body: string; reason: string }): KnowledgeDraft => ({
  entryId: e.id,
  projectId: e.projectId,
  action: "edit",
  before: contentOf(e),
  after: reworded(e, t),
  reason: t.reason,
  proposed: e.kind === "script",
});

export function learnDrafts(v: LearnAnswer, o: { entries: KnowledgeEntry[]; projectId: string; settings: Settings }): KnowledgeDraft[] {
  const byId = new Map(o.entries.map((e) => [e.id, e]));
  return [
    ...v.add.map(
      (a): KnowledgeDraft => ({
        entryId: null,
        projectId: a.scope === "global" ? null : o.projectId,
        action: "add",
        before: null,
        after: contentOf({ ...a, pinned: false, archived: false }),
        reason: a.reason,
        proposed: a.kind === "script",
      }),
    ),
    ...v.edit.flatMap((c) => (byId.has(c.id) ? [rewrite(byId.get(c.id)!, c)] : [])),
    ...v.settings.map(
      (s): KnowledgeDraft => ({
        entryId: settingEntryId(s.key),
        projectId: o.projectId,
        action: "edit",
        before: settingContent(s.key, settingValue(o.settings, s.key)),
        after: settingContent(s.key, s.value),
        reason: s.reason,
        proposed: true,
      }),
    ),
  ];
}

// ---------- prune ----------

export const SHORTLIST = { entries: 40, chars: 30_000 } as const;
// Fewer unpinned entries than this aren't worth a scheduled prune.
export const PRUNE_MIN = 10;

const wordsOf = (e: KnowledgeEntry) => new Set(`${e.title} ${e.summary} ${e.body}`.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
const overlap = (a: Set<string>, b: Set<string>) => {
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both || 1);
};

// The entries one prune reads in full, picked here so it doesn't read them all: near-duplicates side by side, then
// scripts no run called, then those longest without a look. The rest it sees by title.
export function shortlist(entries: KnowledgeEntry[], usage: Map<string, KnowledgeUsage>, limit: { entries: number; chars: number } = SHORTLIST) {
  const open = entries.filter((e) => !e.preset && !e.archived && !e.pinned);
  const words = new Map(open.map((e) => [e.id, wordsOf(e)]));
  const pairs: { a: KnowledgeEntry; b: KnowledgeEntry; score: number }[] = [];
  open.forEach((a, i) => {
    for (const b of open.slice(i + 1)) {
      const score = a.kind === b.kind ? overlap(words.get(a.id)!, words.get(b.id)!) : 0;
      if (score >= 0.5) pairs.push({ a, b, score });
    }
  });
  const looked = (e: KnowledgeEntry) => e.reviewedAt ?? e.createdAt;
  const order = new Set<KnowledgeEntry>();
  for (const p of pairs.sort((x, y) => y.score - x.score)) order.add(p.a).add(p.b);
  const oldest = [...open].sort((a, b) => looked(a) - looked(b));
  for (const e of oldest) if (e.kind === "script" && !usage.get(e.id)?.called) order.add(e);
  for (const e of oldest) order.add(e);
  const full: KnowledgeEntry[] = [];
  let room = limit.chars;
  for (const e of order) {
    const size = e.title.length + e.summary.length + e.body.length;
    if (full.length < limit.entries && size <= room) {
      full.push(e);
      room -= size;
    }
  }
  const taken = new Set(full.map((e) => e.id));
  return { full, rest: entries.filter((e) => !e.preset && !e.archived && !taken.has(e.id)) };
}

// Checks a prune answer. `entries`: the shortlist it was given, as the entries are now.
export function validatePrune(output: unknown, entries: KnowledgeEntry[]): Checked<PruneAnswer> {
  const parsed = pruneSchema.safeParse(output);
  if (!parsed.success) return { ok: false, errors: issues(parsed.error) };
  const v = parsed.data;
  const errors: string[] = [];
  const byId = new Map(entries.map((e) => [e.id, e]));
  const used = new Set<string>();
  for (const id of [...v.archive.map((a) => a.id), ...v.merge.flatMap((m) => m.ids), ...v.edit.map((e) => e.id)]) {
    const e = byId.get(id);
    if (!e) errors.push(`${id}: it wasn't among the entries to review`);
    else if (e.pinned || e.archived) errors.push(`${id}: it's ${e.pinned ? "pinned" : "archived"}`);
    if (used.has(id)) errors.push(`${id}: listed twice`);
    used.add(id);
  }
  for (const m of v.merge) {
    const es = m.ids.flatMap((id) => byId.get(id) ?? []);
    if (!es.length) continue;
    if (es.some((e) => e.kind === "script")) errors.push(`merge ${m.ids.join(", ")}: scripts can't be merged; archive the ones not needed`);
    if (new Set(es.map((e) => e.kind)).size > 1) errors.push(`merge ${m.ids.join(", ")}: they aren't the same kind`);
    for (const p of contentProblems(reworded(es[0]!, m), es[0]!.projectId)) errors.push(`merge ${m.ids.join(", ")}: ${p}`);
  }
  for (const c of v.edit) {
    const e = byId.get(c.id);
    if (e) for (const p of contentProblems(reworded(e, c), e.projectId)) errors.push(`edit ${c.id}: ${p}`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: v };
}

export function pruneDrafts(v: PruneAnswer, entries: KnowledgeEntry[]): KnowledgeDraft[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const archive = (id: string, reason: string): KnowledgeDraft[] => {
    const e = byId.get(id);
    return e ? [{ entryId: id, projectId: e.projectId, action: "archive", before: contentOf(e), after: { ...contentOf(e), archived: true }, reason, proposed: false }] : [];
  };
  return [
    ...v.archive.flatMap((a) => archive(a.id, a.reason)),
    // Merged into the first; the others are archived.
    ...v.merge.flatMap((m) => {
      const es = m.ids.flatMap((id) => byId.get(id) ?? []);
      const into = es[0];
      if (!into) return [];
      const jobs = es.some((e) => !e.jobs.length) ? [] : AGENT_JOBS.filter((j) => es.some((e) => e.jobs.includes(j)));
      const draft = rewrite(into, m);
      return [{ ...draft, after: { ...draft.after, jobs } }, ...es.slice(1).flatMap((e) => archive(e.id, `Merged into “${m.title}”. ${m.reason}`))];
    }),
    ...v.edit.flatMap((c) => (byId.has(c.id) ? [rewrite(byId.get(c.id)!, c)] : [])),
  ];
}
