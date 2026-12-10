import type { Database } from "bun:sqlite";
import type { Work, WorkCard, WorkStatus } from "@factory/core";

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
  pr_url: string | null;
  card_changed: number;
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
    prUrl: r.pr_url,
    cardChanged: r.card_changed === 1,
    cards: cardsOf(r.id),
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
