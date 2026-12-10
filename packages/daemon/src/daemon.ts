// Wires the daemon together: db, event log, project intakes and the HTTP API.
import { type ClickUp, connect, readToken } from "@factory/clickup";
import { type MachineConfig, statePaths } from "@factory/core";
import { openDb } from "@factory/db";
import { mkdirSync } from "node:fs";
import { ensureSecret } from "./auth.ts";
import { createEventLog } from "./event-log.ts";
import { createProjects } from "./projects.ts";
import { createApi, listen } from "./server.ts";
import { setupRoutes } from "./setup.ts";

export interface DaemonDeps {
  // How to reach ClickUp. Default: read the token from config.tokenSource, held in memory only.
  clickup?: () => Promise<ClickUp>;
  // false: don't open the port; call `fetch` directly (tests).
  listen?: boolean;
}

export type DaemonConfig = Pick<MachineConfig, "home" | "port" | "tokenSource" | "syncOverlapMs">;

export function startDaemon(config: DaemonConfig, deps: DaemonDeps = {}) {
  mkdirSync(config.home, { recursive: true, mode: 0o700 });
  const p = statePaths(config.home);
  const secret = ensureSecret(p.auth);
  const db = openDb(p.db);
  const log = createEventLog(db);

  // Connects on first use; a failed token read is retried on the next sync.
  let connection: Promise<ClickUp> | null = null;
  const clickup =
    deps.clickup ??
    (() => {
      connection ??= readToken(config.tokenSource)
        .then((token) => connect(token))
        .catch((err) => {
          connection = null;
          throw err;
        });
      return connection;
    });

  const projects = createProjects({ db, log, clickup, overlapMs: config.syncOverlapMs });
  const startedAt = Date.now();
  let stopping: (() => void) | null = null;
  const stopped = new Promise<void>((resolve) => (stopping = resolve));

  const fetch = createApi({
    secret,
    db,
    log,
    projects,
    startedAt,
    onStop: () => stop(),
    extra: (route) => setupRoutes(route, clickup),
  });
  const server = deps.listen === false ? null : listen(config.port, fetch);

  function stop(): void {
    if (!stopping) return;
    const done = stopping;
    stopping = null;
    projects.stopAll();
    void server?.stop(true);
    db.close();
    done();
  }

  log.append({ kind: "daemon.started", source: "daemon", payload: { pid: process.pid } });
  projects.startAll();

  return { url: server ? `http://127.0.0.1:${server.port}` : null, fetch, secret, db, stop, stopped };
}

export type Daemon = ReturnType<typeof startDaemon>;
