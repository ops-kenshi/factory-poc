import type { Database } from "bun:sqlite";
import { BUDGET_TEXT, budgetOfRow } from "./cards.ts";
import { type Artifact, type ArtifactKind, STAGES, type Stage, type StageName, type StageState, type Work, type WorkCard, type WorkDep, type WorkStatus } from "@factory/core";

type Row = {
  id: string;
  project_id: string;
  number: number;
  title: string;
  summary: string;
  rationale: string;
  status: WorkStatus;
  waiting_reason: string | null;
  branch: string | null;
  worktree_path: string | null;
  pr_url: string | null;
  pr_closed_at: number | null;
  pr_state: "MERGED" | "CLOSED" | null;
  cleaned_at: number | null;
  card_changed: number;
  note: string | null;
  stacks: number;
  created_at: number;
  updated_at: number;
};

export interface NewWork {
  title: string;
  summary: string;
  rationale: string;
  cards: WorkCard[];
  createdByRun?: string | null;
  // The cards' text when the work was made: revision 1's context.
  contextSnapshot: string;
}

export function worksRepo(sqlite: Database) {
  const cardsOf = (workId: string): WorkCard[] =>
    sqlite
      .query<{ card_id: string; part: string | null }, [string]>("SELECT card_id, part FROM work_cards WHERE work_id = ? ORDER BY rowid")
      .all(workId)
      .map((r) => ({ cardId: r.card_id, part: r.part }));
  const depsOf = (workId: string): WorkDep[] =>
    sqlite
      .query<{ depends_on: string; reason: string; source: WorkDep["source"]; merged_at: number | null }, [string]>(
        "SELECT depends_on, reason, source, merged_at FROM work_deps WHERE work_id = ? ORDER BY created_at, rowid",
      )
      .all(workId)
      .map((r) => ({ workId: r.depends_on, reason: r.reason, source: r.source, mergedAt: r.merged_at }));
  // Its cards' budgets added up, as the cards are now (so a card's change shows at once).
  const budgetOf = (workId: string): Work["budget"] => {
    const rows = sqlite
      .query<{ budget_text: string | null; fields_json: string | null }, [string]>(
        `SELECT ${BUDGET_TEXT} AS budget_text, json_extract(raw_json, '$.custom_fields') AS fields_json
           FROM work_cards wc JOIN cards c ON c.project_id = wc.project_id AND c.id = wc.card_id WHERE wc.work_id = ?`,
      )
      .all(workId);
    const known = rows.map(budgetOfRow).filter((n): n is number => n !== null);
    return { usd: known.length ? known.reduce((a, b) => a + b, 0) : null, cards: known.length };
  };
  const stagesOf = (workId: string): Stage[] =>
    sqlite
      .query<{ name: StageName; position: number; state: StageState; started_at: number | null; finished_at: number | null }, [string, string]>(
        "SELECT name, position, state, started_at, finished_at FROM stages WHERE work_id = ? AND revision = (SELECT current_revision FROM works WHERE id = ?) ORDER BY position",
      )
      .all(workId, workId)
      .map((s) => ({ name: s.name, position: s.position, state: s.state, startedAt: s.started_at, finishedAt: s.finished_at }));
  const toWork = (r: Row): Work => ({
    id: r.id,
    projectId: r.project_id,
    number: r.number,
    title: r.title,
    summary: r.summary,
    rationale: r.rationale,
    status: r.status,
    waitingReason: r.waiting_reason,
    branch: r.branch,
    worktreePath: r.worktree_path,
    prUrl: r.pr_url,
    prClosedAt: r.pr_closed_at,
    prState: r.pr_state,
    cleanedAt: r.cleaned_at,
    cardChanged: r.card_changed === 1,
    note: r.note,
    stacks: r.stacks === 1,
    cards: cardsOf(r.id),
    deps: depsOf(r.id),
    budget: budgetOf(r.id),
    stages: stagesOf(r.id),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

  return {
    // A pending work numbered after the project's last one, with its cards and revision 1.
    create(projectId: string, w: NewWork, now = Date.now()): Work {
      const id = Bun.randomUUIDv7();
      const number =
        (sqlite.query<{ n: number | null }, [string]>("SELECT MAX(number) AS n FROM works WHERE project_id = ?").get(projectId)?.n ?? 0) + 1;
      sqlite
        .query(
          `INSERT INTO works(id, project_id, number, title, summary, rationale, status, created_by_run, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(id, projectId, number, w.title, w.summary, w.rationale, w.createdByRun ?? null, now, now);
      const add = sqlite.query("INSERT INTO work_cards(work_id, project_id, card_id, part) VALUES (?, ?, ?, ?)");
      for (const c of w.cards) add.run(id, projectId, c.cardId, c.part);
      sqlite
        .query("INSERT INTO revisions(work_id, number, trigger, context_snapshot, created_at) VALUES (?, 1, 'created', ?, ?)")
        .run(id, w.contextSnapshot, now);
      return this.get(id)!;
    },

    get(id: string): Work | null {
      const r = sqlite.query<Row, [string]>("SELECT * FROM works WHERE id = ?").get(id);
      return r ? toWork(r) : null;
    },

    // Newest first.
    list(projectId: string, opts: { status?: WorkStatus[] } = {}): Work[] {
      const rows = sqlite.query<Row, [string]>("SELECT * FROM works WHERE project_id = ? ORDER BY number DESC").all(projectId);
      return rows.filter((r) => !opts.status || opts.status.includes(r.status)).map(toWork);
    },

    // The project whose works changed last.
    lastActiveProject(): string | null {
      return sqlite.query<{ project_id: string }, []>("SELECT project_id FROM works ORDER BY updated_at DESC LIMIT 1").get()?.project_id ?? null;
    },

    // A work and everything made for it: stages, artifacts, its jobs with their runs, and their retry timers. The event
    // log, footprints and knowledge history keep pointing at its id, so what happened isn't lost.
    delete(id: string): void {
      sqlite.transaction(() => {
        sqlite.query("DELETE FROM timers WHERE key IN (SELECT 'retry:' || id FROM jobs WHERE work_id = ?)").run(id);
        sqlite.query("DELETE FROM jobs WHERE work_id = ?").run(id);
        sqlite.query("DELETE FROM works WHERE id = ?").run(id);
      })();
    },

    // Replaces what `source` said `id` depends on; the other source's stay. A dependency both said keeps grouping's.
    setDeps(id: string, source: WorkDep["source"], deps: { workId: string; reason: string }[], now = Date.now()): void {
      sqlite.transaction(() => {
        sqlite.query("DELETE FROM work_deps WHERE work_id = ? AND source = ?").run(id, source);
        const add = sqlite.query("INSERT OR IGNORE INTO work_deps(work_id, depends_on, reason, source, created_at) VALUES (?, ?, ?, ?, ?)");
        for (const d of deps) if (d.workId !== id) add.run(id, d.workId, d.reason, source, now);
        sqlite.query("UPDATE works SET updated_at = ? WHERE id = ?").run(now, id);
      })();
    },

    // Factory saw `dependsOn`'s branch on the base branch.
    setDepMerged(id: string, dependsOn: string, now = Date.now()): void {
      sqlite.query("UPDATE work_deps SET merged_at = ? WHERE work_id = ? AND depends_on = ? AND merged_at IS NULL").run(now, id, dependsOn);
    },

    // The works that depend on `id`.
    dependents(id: string): string[] {
      return sqlite.query<{ work_id: string }, [string]>("SELECT work_id FROM work_deps WHERE depends_on = ?").all(id).map((r) => r.work_id);
    },

    setStatus(id: string, status: WorkStatus, waitingReason: string | null = null, now = Date.now()): void {
      sqlite.query("UPDATE works SET status = ?, waiting_reason = ?, updated_at = ? WHERE id = ?").run(status, waitingReason, now, id);
    },

    setCheckout(id: string, branch: string, worktreePath: string, now = Date.now()): void {
      sqlite.query("UPDATE works SET branch = ?, worktree_path = ?, updated_at = ? WHERE id = ?").run(branch, worktreePath, now, id);
    },

    setNote(id: string, note: string | null, now = Date.now()): void {
      sqlite.query("UPDATE works SET note = ?, updated_at = ? WHERE id = ?").run(note, now, id);
    },

    setStacks(id: string, stacks: boolean, now = Date.now()): void {
      sqlite.query("UPDATE works SET stacks = ?, updated_at = ? WHERE id = ?").run(stacks ? 1 : 0, now, id);
    },

    setPr(id: string, url: string, now = Date.now()): void {
      sqlite.query("UPDATE works SET pr_url = ?, updated_at = ? WHERE id = ?").run(url, now, id);
    },

    // Its PR was seen merged or closed (once).
    setPrClosed(id: string, state: "MERGED" | "CLOSED", now = Date.now()): void {
      sqlite.query("UPDATE works SET pr_closed_at = ?, pr_state = ?, updated_at = ? WHERE id = ? AND pr_closed_at IS NULL").run(now, state, now, id);
    },

    // Its worktree and local branch are gone.
    setCleaned(id: string, now = Date.now()): void {
      sqlite.query("UPDATE works SET cleaned_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
    },

    // The current revision's stages, made once (all pending).
    createStages(id: string, now = Date.now()): void {
      const rev = sqlite.query<{ r: number }, [string]>("SELECT current_revision AS r FROM works WHERE id = ?").get(id)?.r ?? 1;
      const add = sqlite.query(
        "INSERT INTO stages(id, work_id, revision, name, position, state) VALUES (?, ?, ?, ?, ?, 'pending') ON CONFLICT(work_id, revision, name) DO NOTHING",
      );
      STAGES.forEach((name, i) => add.run(Bun.randomUUIDv7(), id, rev, name, i));
      sqlite.query("UPDATE works SET updated_at = ? WHERE id = ?").run(now, id);
    },

    setStage(id: string, name: StageName, state: StageState, now = Date.now()): void {
      sqlite
        .query(
          `UPDATE stages SET state = ?,
             started_at = CASE WHEN ? = 'running' THEN ? ELSE started_at END,
             finished_at = CASE WHEN ? IN ('passed', 'failed', 'skipped') THEN ? WHEN ? IN ('pending', 'running') THEN NULL ELSE finished_at END
           WHERE work_id = ? AND name = ? AND revision = (SELECT current_revision FROM works WHERE id = ?)`,
        )
        .run(state, state, now, state, now, state, id, name, id);
      sqlite.query("UPDATE works SET updated_at = ? WHERE id = ?").run(now, id);
    },

    addArtifact(a: { workId: string; kind: ArtifactKind; ref?: string | null; content?: string | null; runId?: string | null }, now = Date.now()): void {
      sqlite
        .query(
          "INSERT INTO artifacts(id, work_id, revision, kind, ref, content, run_id, created_at) VALUES (?, ?, (SELECT current_revision FROM works WHERE id = ?), ?, ?, ?, ?, ?)",
        )
        .run(Bun.randomUUIDv7(), a.workId, a.workId, a.kind, a.ref ?? null, a.content ?? null, a.runId ?? null, now);
    },

    // Newest first; `kind` narrows it.
    artifacts(workId: string, kind?: ArtifactKind): Artifact[] {
      type ARow = { id: string; work_id: string; revision: number; kind: ArtifactKind; ref: string | null; content: string | null; run_id: string | null; created_at: number };
      const rows = kind
        ? sqlite.query<ARow, [string, string]>("SELECT * FROM artifacts WHERE work_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC").all(workId, kind)
        : sqlite.query<ARow, [string]>("SELECT * FROM artifacts WHERE work_id = ? ORDER BY created_at DESC, rowid DESC").all(workId);
      return rows.map((r) => ({ id: r.id, workId: r.work_id, revision: r.revision, kind: r.kind, ref: r.ref, content: r.content, runId: r.run_id, createdAt: r.created_at }));
    },

    // Works holding this card that aren't delivered or cancelled, but `exceptId`.
    openWithCard(projectId: string, cardId: string, exceptId: string): string[] {
      return sqlite
        .query<{ id: string }, [string, string, string]>(
          `SELECT w.id FROM works w JOIN work_cards wc ON wc.work_id = w.id
           WHERE wc.project_id = ? AND wc.card_id = ? AND w.id != ? AND w.status NOT IN ('delivered', 'cancelled')`,
        )
        .all(projectId, cardId, exceptId)
        .map((r) => r.id);
    },

    // Marks the live works holding this card: it changed after the work was made.
    markCardChanged(projectId: string, cardId: string, now = Date.now()): number {
      return sqlite
        .query(
          `UPDATE works SET card_changed = 1, updated_at = ? WHERE status != 'cancelled' AND card_changed = 0
             AND id IN (SELECT work_id FROM work_cards WHERE project_id = ? AND card_id = ?)`,
        )
        .run(now, projectId, cardId).changes;
    },
  };
}
