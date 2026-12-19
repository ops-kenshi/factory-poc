import type { Database } from "bun:sqlite";
import { type Card, cardBudget } from "@factory/core";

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
  triage: "ignored" | "needs_human" | null;
  triage_note: string | null;
  work_number: number | null;
  tags_json: string | null;
  budget_text: string | null;
  fields_json: string | null;
};

const tagNames = (json: string | null): string[] => {
  try {
    const tags = JSON.parse(json ?? "[]") as { name?: unknown }[];
    return Array.isArray(tags) ? tags.map((t) => t?.name).filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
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
  triage: r.triage,
  triageNote: r.triage_note,
  workNumber: r.work_number,
  tags: tagNames(r.tags_json),
  budgetUsd: cardBudget(r.budget_text, parseFields(r.fields_json)),
});

const parseFields = (json: string | null): unknown => {
  try {
    return JSON.parse(json ?? "null");
  } catch {
    return null;
  }
};

// Where a card's budget is read from (cardBudget): its description's start, and its custom fields.
export const BUDGET_TEXT = `substr(COALESCE(NULLIF(json_extract(raw_json, '$.text_content'), ''), json_extract(raw_json, '$.description'), ''), 1, 2000)`;
export const budgetOfRow = (r: { budget_text: string | null; fields_json: string | null }) => cardBudget(r.budget_text, parseFields(r.fields_json));

// "status": stored, but only the status (and the times that move with it) changed, as when factory moves a card; or
// the update is factory's own (its date_updated is the one factory's last change left: see touched()).
export type UpsertResult = "inserted" | "updated" | "status" | "unchanged";

// Fields that change with a status move alone.
const STATUS_FIELDS = ["status", "date_updated", "date_closed", "date_done", "orderindex"];
const content = (task: Record<string, unknown>) => JSON.stringify(task, (k, v) => (STATUS_FIELDS.includes(k) ? undefined : v));

export function cardsRepo(sqlite: Database) {
  // Triage counts until someone (not factory) updates the card after it; a card's work is its live (not cancelled) one.
  const triaged = "triage_at >= COALESCE(human_at, date_updated)";
  const columns = `project_id, id, custom_id, name, status, status_type, list_id, url, date_updated, synced_at, gone_at,
    CASE WHEN ${triaged} THEN triage END AS triage,
    CASE WHEN ${triaged} THEN triage_note END AS triage_note,
    (SELECT MIN(w.number) FROM work_cards wc JOIN works w ON w.id = wc.work_id
      WHERE wc.project_id = cards.project_id AND wc.card_id = cards.id AND w.status != 'cancelled') AS work_number,
    json_extract(raw_json, '$.tags') AS tags_json,
    ${BUDGET_TEXT} AS budget_text, json_extract(raw_json, '$.custom_fields') AS fields_json`;
  return {
    // Stores a task if it is new, or newer than the stored copy (by date_updated), or was marked gone.
    upsert(projectId: string, task: CardInput, now = Date.now()): UpsertResult {
      const dateUpdated = Number(task.date_updated ?? 0);
      const stored = sqlite
        .query<{ date_updated: number; gone_at: number | null; raw_json: string; touched_at: number | null }, [string, string]>(
          "SELECT date_updated, gone_at, raw_json, touched_at FROM cards WHERE project_id = ? AND id = ?",
        )
        .get(projectId, task.id);
      if (stored && stored.date_updated >= dateUpdated && stored.gone_at === null) return "unchanged";
      // Factory's own change (a status move, a comment, a tag): it doesn't count as someone updating the card.
      const own = stored?.touched_at === dateUpdated;
      sqlite
        .query(
          `INSERT INTO cards(project_id, id, custom_id, name, status, status_type, list_id, url, date_updated, raw_json, synced_at, human_at)
           VALUES ($project_id, $id, $custom_id, $name, $status, $status_type, $list_id, $url, $date_updated, $raw_json, $now, $date_updated)
           ON CONFLICT(project_id, id) DO UPDATE SET custom_id = $custom_id, name = $name, status = $status,
             status_type = $status_type, list_id = $list_id, url = $url, date_updated = $date_updated,
             raw_json = $raw_json, synced_at = $now, gone_at = NULL,
             human_at = CASE WHEN $own THEN human_at ELSE $date_updated END`,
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
          own: own ? 1 : 0,
        });
      if (!stored) return "inserted";
      if (own) return "status";
      return content(JSON.parse(stored.raw_json)) === content(task as unknown as Record<string, unknown>) ? "status" : "updated";
    },

    // After a full sync: the project's cards it didn't see are gone (deleted, or moved out of the folder). Their ids.
    markGone(projectId: string, seen: string[], now = Date.now()): string[] {
      const keep = new Set(seen);
      const gone = sqlite
        .query<{ id: string }, [string]>("SELECT id FROM cards WHERE project_id = ? AND gone_at IS NULL")
        .all(projectId)
        .map((r) => r.id)
        .filter((id) => !keep.has(id));
      const mark = sqlite.query("UPDATE cards SET gone_at = ? WHERE project_id = ? AND id = ?");
      for (const id of gone) mark.run(now, projectId, id);
      return gone;
    },

    get(projectId: string, id: string): Card | null {
      const r = sqlite.query<Row, [string, string]>(`SELECT ${columns} FROM cards WHERE project_id = ? AND id = ?`).get(projectId, id);
      return r ? toCard(r) : null;
    },

    // The whole ClickUp task as last fetched.
    raw(projectId: string, id: string): Record<string, unknown> | null {
      const r = sqlite.query<{ raw_json: string }, [string, string]>("SELECT raw_json FROM cards WHERE project_id = ? AND id = ?").get(projectId, id);
      return r ? JSON.parse(r.raw_json) : null;
    },

    // The cards' descriptions by card id, for search: plain text, cut to `max` characters. Cards without one, and gone
    // ones, are left out.
    descriptions(projectId: string, max = 4_000): Record<string, string> {
      const rows = sqlite
        .query<{ id: string; text: string | null }, [number, string]>(
          `SELECT id, substr(trim(COALESCE(NULLIF(json_extract(raw_json, '$.text_content'), ''), json_extract(raw_json, '$.description'), '')), 1, ?) AS text
             FROM cards WHERE project_id = ? AND gone_at IS NULL`,
        )
        .all(max, projectId);
      return Object.fromEntries(rows.flatMap((r) => (r.text ? [[r.id, r.text]] : [])));
    },

    // Cards work creation should look at: in one of `statuses`, not gone, in no live work, and not triaged as they
    // are now. `includeTriaged`: also cards already ignored or waiting on a human (a requested regroup).
    candidates(projectId: string, statuses: string[], o: { includeTriaged?: boolean } = {}): Card[] {
      if (!statuses.length) return [];
      const marks = statuses.map(() => "?").join(", ");
      return sqlite
        .query<Row, (string | number)[]>(
          `SELECT * FROM (SELECT ${columns}, triage_at AS t_at, COALESCE(human_at, date_updated) AS h_at FROM cards
             WHERE project_id = ? AND status COLLATE NOCASE IN (${marks}) AND gone_at IS NULL)
           WHERE work_number IS NULL AND (? OR t_at IS NULL OR t_at < h_at) ORDER BY date_updated`,
        )
        .all(projectId, ...statuses, o.includeTriaged ? 1 : 0)
        .map(toCard);
    },

    // After factory changed a card in ClickUp: the date_updated that left, so a sync that sees it knows it's factory's.
    touched(projectId: string, id: string, dateUpdated: number): void {
      if (!dateUpdated) return;
      sqlite.query("UPDATE cards SET touched_at = ? WHERE project_id = ? AND id = ?").run(dateUpdated, projectId, id);
    },

    // Records work creation's decision about a card, as of its date_updated then.
    setTriage(projectId: string, id: string, triage: "ignored" | "needs_human", note: string, dateUpdated: number): void {
      sqlite
        .query("UPDATE cards SET triage = ?, triage_note = ?, triage_at = ? WHERE project_id = ? AND id = ?")
        .run(triage, note, dateUpdated, projectId, id);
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
