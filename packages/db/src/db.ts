// The daemon's SQLite store (bun:sqlite, WAL). Only the daemon opens it.
import { Database } from "bun:sqlite";
import { cardsRepo } from "./cards.ts";
import { cursorsRepo } from "./cursors.ts";
import { eventsRepo } from "./events.ts";
import { footprintsRepo } from "./footprints.ts";
import { jobsRepo } from "./jobs.ts";
import { knowledgeRepo } from "./knowledge.ts";
import { MIGRATIONS } from "./migrations.ts";
import { projectsRepo } from "./projects.ts";
import { settingsRepo } from "./settings.ts";
import { syncRepo } from "./sync.ts";
import { timersRepo } from "./timers.ts";
import { worksRepo } from "./works.ts";

// Runs the migrations not yet applied, each in its own transaction.
export function migrate(sqlite: Database): number {
  const current = sqlite.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  if (current > MIGRATIONS.length) {
    throw new Error(`The db is at version ${current}, newer than this factory (${MIGRATIONS.length})`);
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    sqlite.transaction(() => {
      sqlite.exec(MIGRATIONS[v]!);
      sqlite.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return MIGRATIONS.length;
}

// Opens (creating if needed) and migrates the db. ":memory:" works for tests.
export function openDb(path: string) {
  const sqlite = new Database(path, { create: true, strict: true });
  sqlite.exec("PRAGMA journal_mode = WAL");
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec("PRAGMA busy_timeout = 5000");
  migrate(sqlite);
  const settings = settingsRepo(sqlite);
  return {
    sqlite,
    // Runs fn in one transaction; nested calls join the outer one.
    tx: <T>(fn: () => T): T => sqlite.transaction(fn)(),
    close: () => sqlite.close(),
    projects: projectsRepo(sqlite),
    settings,
    cards: cardsRepo(sqlite),
    sync: syncRepo(sqlite),
    events: eventsRepo(sqlite),
    cursors: cursorsRepo(sqlite),
    works: worksRepo(sqlite),
    jobs: jobsRepo(sqlite),
    timers: timersRepo(sqlite),
    footprints: footprintsRepo(sqlite),
    knowledge: knowledgeRepo(sqlite, settings),
  };
}

export type Db = ReturnType<typeof openDb>;
