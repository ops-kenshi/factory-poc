import type { Database } from "bun:sqlite";
import type { FactoryEvent, NewEvent } from "@factory/core";

type Row = {
  seq: number;
  id: string;
  project_id: string | null;
  kind: string;
  source: string;
  work_id: string | null;
  job_id: string | null;
  run_id: string | null;
  card_id: string | null;
  external_id: string | null;
  payload_json: string;
  at: number;
};

const toEvent = (r: Row): FactoryEvent => ({
  seq: r.seq,
  id: r.id,
  projectId: r.project_id,
  kind: r.kind,
  source: r.source,
  workId: r.work_id,
  jobId: r.job_id,
  runId: r.run_id,
  cardId: r.card_id,
  externalId: r.external_id,
  payload: JSON.parse(r.payload_json),
  at: r.at,
});

// The append-only event log. Rows are never updated or deleted.
export function eventsRepo(sqlite: Database) {
  return {
    // Appends one event. Returns null when an event with the same external id is already logged.
    append(e: NewEvent, now = Date.now()): FactoryEvent | null {
      const r = sqlite
        .query<Row, Record<string, string | number | null>>(
          `INSERT INTO events(id, project_id, kind, source, work_id, job_id, run_id, card_id, external_id, payload_json, at)
           VALUES ($id, $project_id, $kind, $source, $work_id, $job_id, $run_id, $card_id, $external_id, $payload_json, $at)
           ON CONFLICT DO NOTHING RETURNING *`,
        )
        .get({
          id: Bun.randomUUIDv7(),
          project_id: e.projectId ?? null,
          kind: e.kind,
          source: e.source,
          work_id: e.workId ?? null,
          job_id: e.jobId ?? null,
          run_id: e.runId ?? null,
          card_id: e.cardId ?? null,
          external_id: e.externalId ?? null,
          payload_json: JSON.stringify(e.payload ?? {}),
          at: now,
        });
      return r ? toEvent(r) : null;
    },

    // Events after a seq, oldest first.
    after(seq: number, opts: { projectId?: string; limit?: number } = {}): FactoryEvent[] {
      const limit = opts.limit ?? 500;
      const rows = opts.projectId
        ? sqlite
            .query<Row, [number, string, number]>("SELECT * FROM events WHERE seq > ? AND project_id = ? ORDER BY seq LIMIT ?")
            .all(seq, opts.projectId, limit)
        : sqlite.query<Row, [number, number]>("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?").all(seq, limit);
      return rows.map(toEvent);
    },

    // The newest events, newest first.
    latest(o: { projectId?: string; kind?: string; limit: number }): FactoryEvent[] {
      return sqlite
        .query<Row, [string | null, string | null, number]>("SELECT * FROM events WHERE (?1 IS NULL OR project_id = ?1) AND (?2 IS NULL OR kind = ?2) ORDER BY seq DESC LIMIT ?3")
        .all(o.projectId ?? null, o.kind ?? null, o.limit)
        .map(toEvent);
    },

    // How a run ended: its run.succeeded or run.failed event, if it has one.
    runEnd(runId: string): FactoryEvent | null {
      const r = sqlite
        .query<Row, [string]>("SELECT * FROM events WHERE run_id = ? AND kind IN ('run.succeeded', 'run.failed') ORDER BY seq DESC LIMIT 1")
        .get(runId);
      return r ? toEvent(r) : null;
    },

    lastSeq(): number {
      return sqlite.query<{ seq: number | null }, []>("SELECT MAX(seq) AS seq FROM events").get()!.seq ?? 0;
    },
  };
}
