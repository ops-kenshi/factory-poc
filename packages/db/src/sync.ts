import type { Database } from "bun:sqlite";
import type { SyncState } from "@factory/core";

type Row = {
  project_id: string;
  source: string;
  cursor_ms: number | null;
  last_started_at: number | null;
  last_finished_at: number | null;
  last_error: string | null;
};

const toState = (r: Row): SyncState => ({
  projectId: r.project_id,
  source: r.source,
  cursorMs: r.cursor_ms,
  lastStartedAt: r.last_started_at,
  lastFinishedAt: r.last_finished_at,
  lastError: r.last_error,
});

export function syncRepo(sqlite: Database) {
  const ensure = (projectId: string, source: string) =>
    sqlite.query("INSERT OR IGNORE INTO sync_state(project_id, source) VALUES (?, ?)").run(projectId, source);

  return {
    get(projectId: string, source: string): SyncState {
      ensure(projectId, source);
      return toState(
        sqlite.query<Row, [string, string]>("SELECT * FROM sync_state WHERE project_id = ? AND source = ?").get(projectId, source)!,
      );
    },

    started(projectId: string, source: string, now = Date.now()): void {
      ensure(projectId, source);
      sqlite.query("UPDATE sync_state SET last_started_at = ? WHERE project_id = ? AND source = ?").run(now, projectId, source);
    },

    // A finished sync: moves the cursor forward (never back) and clears the error.
    finished(projectId: string, source: string, cursorMs: number | null, now = Date.now()): void {
      ensure(projectId, source);
      sqlite
        .query(
          `UPDATE sync_state SET cursor_ms = MAX(COALESCE(cursor_ms, 0), COALESCE(?, 0)), last_finished_at = ?, last_error = NULL
           WHERE project_id = ? AND source = ?`,
        )
        .run(cursorMs, now, projectId, source);
    },

    // Forgets the cursor, so the next sync reads everything (e.g. after the folder changed).
    reset(projectId: string, source: string): void {
      ensure(projectId, source);
      sqlite.query("UPDATE sync_state SET cursor_ms = NULL WHERE project_id = ? AND source = ?").run(projectId, source);
    },

    failed(projectId: string, source: string, error: string): void {
      ensure(projectId, source);
      sqlite.query("UPDATE sync_state SET last_error = ? WHERE project_id = ? AND source = ?").run(error, projectId, source);
    },
  };
}
