// Footprints (what factory changed on ClickUp, in order) and the snapshots that mark points in them.
import type { Database } from "bun:sqlite";
import type { Footprint, FootprintKind, SnapshotTag } from "@factory/core";

type FootprintRow = {
  id: string;
  project_id: string;
  seq: number;
  card_id: string;
  kind: string;
  target: string;
  before_json: string | null;
  after_json: string | null;
  work_id: string | null;
  job_id: string | null;
  run_id: string | null;
  at: number;
  undone_at: number | null;
};
type SnapshotRow = { id: string; project_id: string; name: string; seq: number; auto: number; work_id: string | null; created_at: number };

const toFootprint = (r: FootprintRow): Footprint => ({
  id: r.id,
  projectId: r.project_id,
  seq: r.seq,
  cardId: r.card_id,
  kind: r.kind as FootprintKind,
  target: r.target,
  before: r.before_json === null ? null : JSON.parse(r.before_json),
  after: r.after_json === null ? null : JSON.parse(r.after_json),
  workId: r.work_id,
  jobId: r.job_id,
  runId: r.run_id,
  at: r.at,
  undoneAt: r.undone_at,
});
const toSnapshot = (r: SnapshotRow): SnapshotTag => ({
  id: r.id,
  projectId: r.project_id,
  name: r.name,
  seq: r.seq,
  auto: r.auto === 1,
  workId: r.work_id,
  createdAt: r.created_at,
});

export type NewFootprint = Pick<Footprint, "projectId" | "cardId" | "kind" | "target" | "before" | "after"> &
  Partial<Pick<Footprint, "workId" | "jobId" | "runId">>;

export function footprintsRepo(sqlite: Database) {
  const json = (v: string | null) => (v === null ? null : JSON.stringify(v));
  return {
    record(f: NewFootprint, now = Date.now()): Footprint {
      const row = sqlite
        .query<FootprintRow, (string | number | null)[]>(
          `INSERT INTO footprints(id, project_id, card_id, kind, target, before_json, after_json, work_id, job_id, run_id, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(Bun.randomUUIDv7(), f.projectId, f.cardId, f.kind, f.target, json(f.before), json(f.after), f.workId ?? null, f.jobId ?? null, f.runId ?? null, now)!;
      return toFootprint(row);
    },

    // Newest first.
    list(projectId: string, o: { limit?: number } = {}): Footprint[] {
      return sqlite
        .query<FootprintRow, [string, number]>("SELECT * FROM footprints WHERE project_id = ? ORDER BY seq DESC LIMIT ?")
        .all(projectId, o.limit ?? 500)
        .map(toFootprint);
    },

    // Those a restore to `seq` would undo: after it, not undone yet. Oldest first.
    after(projectId: string, seq: number): Footprint[] {
      return sqlite
        .query<FootprintRow, [string, number]>("SELECT * FROM footprints WHERE project_id = ? AND seq > ? AND undone_at IS NULL ORDER BY seq")
        .all(projectId, seq)
        .map(toFootprint);
    },

    // The newest seq of a project (0 when there's none).
    head(projectId: string): number {
      return sqlite.query<{ s: number | null }, [string]>("SELECT MAX(seq) AS s FROM footprints WHERE project_id = ?").get(projectId)!.s ?? 0;
    },

    // Whether factory's last change to a card's tag, not undone, put it on.
    tagged(projectId: string, cardId: string, tag: string): boolean {
      const row = sqlite
        .query<{ kind: string }, [string, string, string]>(
          "SELECT kind FROM footprints WHERE project_id = ? AND card_id = ? AND target = ? COLLATE NOCASE AND undone_at IS NULL ORDER BY seq DESC LIMIT 1",
        )
        .get(projectId, cardId, `tag:${tag}`);
      return row?.kind === "tag.add";
    },

    markUndone(ids: string[], now = Date.now()): void {
      const q = sqlite.query("UPDATE footprints SET undone_at = ? WHERE id = ?");
      for (const id of ids) q.run(now, id);
    },

    snapshots: {
      create(s: { projectId: string; name: string; seq: number; auto?: boolean; workId?: string | null }, now = Date.now()): SnapshotTag {
        const row = sqlite
          .query<SnapshotRow, (string | number | null)[]>(
            "INSERT INTO snapshots(id, project_id, name, seq, auto, work_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
          )
          .get(Bun.randomUUIDv7(), s.projectId, s.name, s.seq, s.auto ? 1 : 0, s.workId ?? null, now)!;
        return toSnapshot(row);
      },
      // Newest point first.
      list(projectId: string): SnapshotTag[] {
        return sqlite
          .query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE project_id = ? ORDER BY seq DESC, created_at DESC")
          .all(projectId)
          .map(toSnapshot);
      },
      get(id: string): SnapshotTag | null {
        const r = sqlite.query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE id = ?").get(id);
        return r ? toSnapshot(r) : null;
      },
      remove(id: string): void {
        sqlite.query("DELETE FROM snapshots WHERE id = ?").run(id);
      },
    },
  };
}
