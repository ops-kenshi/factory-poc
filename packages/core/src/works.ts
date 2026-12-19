// Works, jobs and runs (docs/WORK_ORDERS.md), and the work-creation job's output: what Claude returns when it groups
// ready-for-ai cards into works, with the checks a JSON schema can't express.
import { z } from "zod";

export const WORK_STATUSES = ["pending", "active", "waiting", "delivered", "cancelled"] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

export interface WorkCard {
  cardId: string;
  // Set when a card is split across works: which part this work does.
  part: string | null;
}

// Planning → Development → Testing → Delivery.
export const STAGES = ["planning", "development", "testing", "delivery"] as const;
export type StageName = (typeof STAGES)[number];
export type StageState = "pending" | "running" | "passed" | "failed" | "skipped";

export interface Stage {
  name: StageName;
  position: number;
  state: StageState;
  startedAt: number | null;
  finishedAt: number | null;
}

export type ArtifactKind = "branch" | "worktree" | "base_sha" | "base_branch" | "plan" | "dev_summary" | "test_report" | "test_log" | "commit" | "pr" | "setup";

export interface Artifact {
  id: string;
  workId: string;
  revision: number;
  kind: ArtifactKind;
  ref: string | null;
  content: string | null;
  runId: string | null;
  createdAt: number;
}

// Another work this one builds on (docs/WORK_ORDERS.md "Blockers"): grouping or planning said so.
export interface WorkDep {
  workId: string;
  reason: string;
  source: "grouping" | "planning";
  // When factory saw its branch on the base branch.
  mergedAt: number | null;
}

// How a dependency stands: its work isn't delivered yet, its PR is open, or its branch is on the base branch.
export type BlockerState = "waiting" | "in review" | "merged";

export interface Blocker {
  work: Pick<Work, "id" | "number" | "title" | "status" | "branch" | "prUrl">;
  reason: string;
  source: WorkDep["source"];
  state: BlockerState;
}

export const blockerState = (dep: Pick<WorkDep, "mergedAt">, on: Pick<Work, "status">): BlockerState =>
  dep.mergedAt ? "merged" : on.status === "delivered" ? "in review" : "waiting";

// A work's blockers, from the project's works (a dependency deleted since is left out; a daemon from before
// dependencies sends none).
export function blockersOf(w: Pick<Work, "deps">, all: Work[]): Blocker[] {
  const byId = new Map(all.map((x) => [x.id, x]));
  return (w.deps ?? []).flatMap((d) => {
    const on = byId.get(d.workId);
    if (!on) return [];
    const { id, number, title, status, branch, prUrl } = on;
    return [{ work: { id, number, title, status, branch, prUrl }, reason: d.reason, source: d.source, state: blockerState(d, on) }];
  });
}

// GET /needs-you: what factory can't get past without you, the most urgent first. `approval`: a change learn or prune
// proposed (`holds`: the work it keeps waiting); `stuck`: a work out of tries. `target`: where to go to deal with it.
export interface NeedsYou {
  kind: "approval" | "stuck";
  projectId: string | null;
  title: string;
  why: string;
  holds: number | null;
  target: { kind: "work" | "knowledge"; id: string };
}

export interface Work {
  id: string;
  projectId: string;
  // WO-<number>, per project.
  number: number;
  title: string;
  summary: string;
  rationale: string;
  status: WorkStatus;
  waitingReason: string | null;
  branch: string | null;
  worktreePath: string | null;
  prUrl: string | null;
  // When factory saw its PR merged or closed, and which (MERGED or CLOSED).
  prClosedAt: number | null;
  prState: "MERGED" | "CLOSED" | null;
  // When its worktree and local branch were removed, once its PR merged or closed or it was cancelled.
  cleanedAt: number | null;
  // A card changed after the work was made (revisions come later).
  cardChanged: boolean;
  // What you said when you last retried or started it (`n`): the next Claude run of its stages reads it, then it's
  // cleared. Development continues Planning's conversation, so a note given to Planning reaches it too.
  note: string | null;
  // You let it go on while the works it builds on are separate branches in review: it starts from the one that holds
  // the most, and its Development run merges the others in with factory-stack (docs/WORK_ORDERS.md "Blockers").
  stacks: boolean;
  cards: WorkCard[];
  // The works it builds on.
  deps: WorkDep[];
  // What its cards say may be spent on them, added up (as they are now): `usd` is null when none says, `cards` is how
  // many do.
  budget: { usd: number | null; cards: number };
  stages: Stage[];
  createdAt: number;
  updatedAt: number;
}

export const JOB_TYPES = ["work-creation", "tracker.move", "worktree", "base", "planning", "development", "testing", "delivery", "learn", "prune"] as const;
export type JobType = (typeof JOB_TYPES)[number];
// Agent jobs share the AI pool (one at a time by default); the rest run in the shell pool.
export const AGENT_JOB_TYPES: readonly string[] = ["work-creation", "planning", "development", "testing", "learn", "prune"];
// They look back at finished work: they run when nothing else is queued, and never change a work's state.
export const KNOWLEDGE_JOB_TYPES: readonly string[] = ["learn", "prune"];

export type JobState = "queued" | "leased" | "waiting" | "succeeded" | "failed" | "cancelled";

export interface Job {
  id: string;
  projectId: string;
  type: string;
  workId: string | null;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  notBefore: number;
  dedupeKey: string;
  payload: Record<string, unknown>;
  createdByEvent: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export type RunOutcome = "running" | "succeeded" | "failed" | "cancelled" | "lost";

export interface Run {
  id: string;
  jobId: string;
  attempt: number;
  outcome: RunOutcome;
  exitCode: number | null;
  model: string | null;
  sessionId: string | null;
  // The run whose conversation this one continued, or with `copy` a copy of (docs/WORK_ORDERS.md "Sessions").
  continues: { runId: string; copy: boolean } | null;
  tmuxSession: string | null;
  dir: string;
  costUsd: number | null;
  tokens: Record<string, number> | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

// ---------- work creation ----------

const cardRef = z.strictObject({
  id: z.string().min(1),
  // When a card is split across works, what this work does of it; null otherwise.
  part: z.string().min(1).nullable(),
});

export const workCreationSchema = z.strictObject({
  version: z.literal(1),
  works: z.array(
    z.strictObject({
      key: z.string().min(1),
      title: z.string().min(1).max(120),
      summary: z.string().min(1),
      rationale: z.string(),
      cards: z.array(cardRef).min(1),
      // The works whose changes this one's cards need to work: another key here, or WO-<n> of an open or in-review
      // work.
      depends_on: z.array(z.strictObject({ work: z.string().min(1), reason: z.string().min(1) })).default([]),
    }),
  ),
  ignored: z.array(z.strictObject({ card_id: z.string().min(1), reason: z.string().min(1) })),
  needs_human: z.array(z.strictObject({ card_ids: z.array(z.string().min(1)).min(1), question: z.string().min(1) })),
});

export type WorkCreation = z.infer<typeof workCreationSchema>;

// The JSON schema handed to `claude --json-schema`.
// For claude's --json-schema, which refuses zod's default "$schema" (draft 2020-12): draft-7 keywords, no "$schema".
export const workCreationJsonSchema = (): Record<string, unknown> => {
  const { $schema: _, ...schema } = z.toJSONSchema(workCreationSchema, { target: "draft-7" });
  return schema;
};

// Checks an output against the cards it was given: every id known, every card placed exactly once overall (or split
// with a part in each work), no work empty. Returns the output or the list of problems.
export function validateWorkCreation(
  output: unknown,
  cardIds: string[],
  // The WO numbers a work may depend on.
  workNumbers: number[] = [],
): { ok: true; value: WorkCreation } | { ok: false; errors: string[] } {
  const parsed = workCreationSchema.safeParse(output);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".") || "output"}: ${i.message}`) };
  const v = parsed.data;
  const errors: string[] = [];
  const known = new Set(cardIds);
  const inWorks = new Map<string, number>();
  const keys = new Set<string>();

  for (const w of v.works) {
    if (keys.has(w.key)) errors.push(`works: the key "${w.key}" is used twice`);
    keys.add(w.key);
    const seen = new Set<string>();
    for (const c of w.cards) {
      if (!known.has(c.id)) errors.push(`works.${w.key}: card ${c.id} wasn't in the input`);
      if (seen.has(c.id)) errors.push(`works.${w.key}: card ${c.id} is listed twice`);
      seen.add(c.id);
      inWorks.set(c.id, (inWorks.get(c.id) ?? 0) + 1);
    }
  }
  for (const w of v.works) {
    for (const c of w.cards) {
      if ((inWorks.get(c.id) ?? 0) > 1 && !c.part) errors.push(`works.${w.key}: card ${c.id} is in more than one work, so it needs a part`);
    }
  }

  // Dependencies: known keys or WO numbers, none on itself, no cycle among the new works.
  const numbers = new Set(workNumbers);
  const edges = new Map<string, string[]>();
  for (const w of v.works) {
    const to: string[] = [];
    for (const d of w.depends_on) {
      const wo = d.work.match(/^WO-(\d+)$/i);
      if (wo) {
        if (!numbers.has(Number(wo[1]))) errors.push(`works.${w.key}: depends on ${d.work}, which isn't an open or in-review work`);
      } else if (d.work === w.key) errors.push(`works.${w.key}: depends on itself`);
      else if (!keys.has(d.work)) errors.push(`works.${w.key}: depends on "${d.work}", which isn't a work here`);
      else to.push(d.work);
    }
    edges.set(w.key, to);
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (k: string, path: string[]): void => {
    if (state.get(k) === "done") return;
    if (state.get(k) === "visiting") {
      errors.push(`works: the dependencies go round in a circle: ${[...path.slice(path.indexOf(k)), k].join(" → ")}`);
      return;
    }
    state.set(k, "visiting");
    for (const n of edges.get(k) ?? []) visit(n, [...path, k]);
    state.set(k, "done");
  };
  for (const k of edges.keys()) visit(k, []);

  const elsewhere = new Map<string, string>();
  for (const i of v.ignored) {
    if (!known.has(i.card_id)) errors.push(`ignored: card ${i.card_id} wasn't in the input`);
    elsewhere.set(i.card_id, "ignored");
  }
  for (const n of v.needs_human) {
    for (const id of n.card_ids) {
      if (!known.has(id)) errors.push(`needs_human: card ${id} wasn't in the input`);
      if (elsewhere.has(id)) errors.push(`needs_human: card ${id} is also ${elsewhere.get(id)}`);
      elsewhere.set(id, "needs_human");
    }
  }
  for (const [id, where] of elsewhere) {
    if (inWorks.has(id)) errors.push(`${where}: card ${id} is also in a work`);
  }
  for (const id of cardIds) {
    if (!inWorks.has(id) && !elsewhere.has(id)) errors.push(`card ${id} is missing: put it in a work, ignored or needs_human`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: v };
}

// A command a run was refused, as you'd allow it: what it's called in the list, and its permission rules.
export interface AllowChoice {
  label: string;
  rules: string[];
}
