import type { Database } from "bun:sqlite";
import type { Card } from "@factory/core";

// The fields of a ClickUp task the store keeps as columns. The whole task is kept in raw_json too.
export interface CardInput {
  id: string;
  custom_id?: string | null;
  name: string;
  url: string;
  list: { id: string };
  status?: { status: string; type?: string };
  date_updated?: string;
}

type Row = {
  project_id: string;
  id: string;
  custom_id: string | null;
  name: string;
  status: string;
  status_type: string | null;
  list_id: string;
  url: string;
  date_updated: number;
  synced_at: number;
  gone_at: number | null;
};

const toCard = (r: Row): Card => ({
  projectId: r.project_id,
  id: r.id,
  customId: r.custom_id,
  name: r.name,
  status: r.status,
  statusType: r.status_type,
  listId: r.list_id,
  url: r.url,
  dateUpdated: r.date_updated,
  syncedAt: r.synced_at,
  goneAt: r.gone_at,
});

export type UpsertResult = "inserted" | "updated" | "unchanged";

export function cardsRepo(sqlite: Database) {
  const columns = "project_id, id, custom_id, name, status, status_type, list_id, url, date_updated, synced_at, gone_at";
  return {
    // Stores a task if it is new, or newer than the stored copy (by date_updated), or was marked gone.
    upsert(projectId: string, task: CardInput, now = Date.now()): UpsertResult {
      const dateUpdated = Number(task.date_updated ?? 0);
      const stored = sqlite
        .query<{ date_updated: number; gone_at: number | null }, [string, string]>(
          "SELECT date_updated, gone_at FROM cards WHERE project_id = ? AND id = ?",
        )
        .get(projectId, task.id);
      if (stored && stored.date_updated >= dateUpdated && stored.gone_at === null) return "unchanged";
      sqlite
        .query(
          `INSERT INTO cards(project_id, id, custom_id, name, status, status_type, list_id, url, date_updated, raw_json, synced_at)
           VALUES ($project_id, $id, $custom_id, $name, $status, $status_type, $list_id, $url, $date_updated, $raw_json, $now)
           ON CONFLICT(project_id, id) DO UPDATE SET custom_id = $custom_id, name = $name, status = $status,
             status_type = $status_type, list_id = $list_id, url = $url, date_updated = $date_updated,
             raw_json = $raw_json, synced_at = $now, gone_at = NULL`,
        )
        .run({
          project_id: projectId,
          id: task.id,
          custom_id: task.custom_id ?? null,
          name: task.name,
          status: task.status?.status ?? "",
          status_type: task.status?.type ?? null,
          list_id: task.list.id,
          url: task.url,
          date_updated: dateUpdated,
          raw_json: JSON.stringify(task),
          now,
        });
      return stored ? "updated" : "inserted";
    },

    get(projectId: string, id: string): Card | null {
      const r = sqlite.query<Row, [string, string]>(`SELECT ${columns} FROM cards WHERE project_id = ? AND id = ?`).get(projectId, id);
      return r ? toCard(r) : null;
    },

    // Newest change first. Cards marked gone are left out.
    list(projectId: string, opts: { status?: string } = {}): Card[] {
      const rows = opts.status
        ? sqlite
            .query<Row, [string, string]>(
              `SELECT ${columns} FROM cards WHERE project_id = ? AND status = ? COLLATE NOCASE AND gone_at IS NULL ORDER BY date_updated DESC`,
            )
            .all(projectId, opts.status)
        : sqlite
            .query<Row, [string]>(`SELECT ${columns} FROM cards WHERE project_id = ? AND gone_at IS NULL ORDER BY date_updated DESC`)
            .all(projectId);
      return rows.map(toCard);
    },
  };
}
