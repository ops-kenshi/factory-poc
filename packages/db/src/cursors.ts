import type { Database } from "bun:sqlite";

// How far a reader (the dispatcher, later) has read the event log.
export function cursorsRepo(sqlite: Database) {
  return {
    get(name: string): number {
      return sqlite.query<{ seq: number }, [string]>("SELECT seq FROM cursors WHERE name = ?").get(name)?.seq ?? 0;
    },

    set(name: string, seq: number): void {
      sqlite
        .query("INSERT INTO cursors(name, seq) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET seq = excluded.seq")
        .run(name, seq);
    },
  };
}
