// Timers: a retry or a debounce that fires later, as a timer.fired event. One per key.
import type { Database } from "bun:sqlite";

export interface Timer {
  id: string;
  kind: string;
  key: string;
  fireAt: number;
  payload: Record<string, unknown>;
}

export function timersRepo(sqlite: Database) {
  return {
    // Sets the timer for `key`, replacing any earlier one.
    set(t: Omit<Timer, "id">): void {
      sqlite
        .query(
          `INSERT INTO timers(id, kind, key, fire_at, payload_json) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, fire_at = excluded.fire_at, payload_json = excluded.payload_json`,
        )
        .run(Bun.randomUUIDv7(), t.kind, t.key, t.fireAt, JSON.stringify(t.payload));
    },

    due(now = Date.now()): Timer[] {
      return sqlite
        .query<{ id: string; kind: string; key: string; fire_at: number; payload_json: string }, [number]>(
          "SELECT * FROM timers WHERE fire_at <= ? ORDER BY fire_at",
        )
        .all(now)
        .map((r) => ({ id: r.id, kind: r.kind, key: r.key, fireAt: r.fire_at, payload: JSON.parse(r.payload_json) }));
    },

    remove(id: string): void {
      sqlite.query("DELETE FROM timers WHERE id = ?").run(id);
    },
  };
}
