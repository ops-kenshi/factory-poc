// Wires the daemon together: db, event log, project intakes, the dispatcher, the runner, timers and the HTTP API.
import { type Launcher, TmuxLauncher } from "@factory/agent";
import { type ClickUp, connect, readToken } from "@factory/clickup";
import { codeVersion, DEFAULT_ALIAS, type MachineConfig, statePaths } from "@factory/core";
import { openDb } from "@factory/db";
import type { Uploader } from "@factory/gh";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { ensureSecret } from "./auth.ts";
import { controlRules } from "./commands.ts";
import { cleanupHandlers } from "./cleanup.ts";
import { createDispatcher } from "./dispatcher.ts";
import { createEventLog } from "./event-log.ts";
import { ghRoutes } from "./gh-routes.ts";
import { knowledgeRoutes } from "./knowledge-routes.ts";
import { learnHandler } from "./learn.ts";
import { createProjects } from "./projects.ts";
import { pruneHandler } from "./prune.ts";
import { createRunner } from "./runner.ts";
import { fireTimers } from "./scheduler.ts";
import { createApi, listen } from "./server.ts";
import { setupRoutes } from "./setup.ts";
import { runKey, stackRoutes } from "./stack.ts";
import { commentRoutes } from "./comment-routes.ts";
import { snapshotRoutes } from "./snapshot-routes.ts";
import { stageHandlers } from "./stages.ts";
import { workCreationHandler } from "./work-creation.ts";
import { workRoutes } from "./work-routes.ts";

// factory's own checkout: a clone never clears a folder holding it.
const FACTORY_ROOT = resolve(import.meta.dir, "../../..");
const TICK_MS = 1000;
const REAP_MS = 30_000;

// tmux and claude found on PATH when the daemon starts; a run fails with a clear error if one is missing.
function defaultLauncher(): Launcher {
  const missing = (what: string): never => {
    throw new Error(`${what} isn't on the daemon's PATH. Run \`just preflight\`, then restart the daemon.`);
  };
  const claude = Bun.which("claude");
  const tmux = Bun.which("tmux");
  const real = claude && tmux ? new TmuxLauncher({ claude, tmux, bun: process.execPath, path: process.env.PATH ?? "" }) : null;
  return {
    start: (spec) => (real ? real.start(spec) : missing(claude ? "tmux" : "claude")),
    state: (dir, session) => (real ? real.state(dir, session) : { state: "lost" }),
    kill: (session) => real?.kill(session),
    sessions: () => real?.sessions() ?? [],
  };
}

// This machine's stable id, made once.
function machineId(file: string): string {
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const id = crypto.randomUUID();
  writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
}

export interface DaemonDeps {
  // How to reach ClickUp. Default: read the token from config.tokenSource, held in memory only.
  clickup?: () => Promise<ClickUp>;
  // false: don't open the port; call `fetch` directly (tests).
  listen?: boolean;
  // How agent runs start (default: claude -p in factory's tmux).
  launcher?: Launcher;
  // false: no timer loop; tests call `tick` themselves.
  loop?: boolean;
  // gh's path for Delivery (default: found on PATH; null when it isn't there).
  gh?: string | null;
  // How a PR's images are uploaded (default: @factory/gh's browser).
  upload?: Uploader;
  // The GitHub repo a checkout's origin names (default: read from its remote).
  repoOf?: (cwd: string) => Promise<string | null>;
  // How a card's image attachment is downloaded (default: fetch; its link is signed, no token is sent).
  download?: typeof fetch;
}

export type DaemonConfig = Pick<MachineConfig, "home" | "port" | "tokenSource" | "syncOverlapMs"> & Partial<Pick<MachineConfig, "alias">>;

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

  const deny = controlRules(config.home, config.alias ?? DEFAULT_ALIAS);
  const projects = createProjects({ db, log, clickup, overlapMs: config.syncOverlapMs });
  mkdirSync(p.runs, { recursive: true, mode: 0o700 });
  const gh = deps.gh === undefined ? Bun.which("gh") : deps.gh;
  const runner = createRunner({
    db,
    log,
    launcher: deps.launcher ?? defaultLauncher(),
    holder: machineId(p.machineId),
    runsDir: p.runs,
    handlers: { "work-creation": workCreationHandler(db), learn: learnHandler(db, deny), prune: pruneHandler(db), ...stageHandlers({ deny, db, clickup, worksDir: p.works, gh, images: { profile: p.browser, uploads: p.uploads, debug: p.uploadDebug }, upload: deps.upload, repoOf: deps.repoOf, stack: { url: `http://127.0.0.1:${config.port}`, key: (runId) => runKey(secret, runId) } }), ...cleanupHandlers({ db, gh }) },
  });
  // New jobs start without waiting for the next tick.
  const dispatcher = createDispatcher(db, log, {
    onApplied: (_e, actions) => {
      for (const a of actions) {
        if (a.kind === "cancelWork") runner.killWork(a.workId);
        if (a.kind === "stopJob") runner.killJob(a.jobId);
      }
      if (actions.some((a) => a.kind === "enqueue" || (a.kind === "jobState" && a.state === "queued"))) queueMicrotask(() => runner.tick());
    },
  });
  const tick = () => {
    try {
      fireTimers(db, log);
      runner.tick();
    } catch (err) {
      console.error(`[tick] ${err instanceof Error ? err.stack : err}`);
    }
  };
  const startedAt = Date.now();
  let stopping: (() => void) | null = null;
  const stopped = new Promise<void>((resolve) => (stopping = resolve));

  const fetch = createApi({
    secret,
    db,
    log,
    projects,
    startedAt,
    code: codeVersion(),
    onStop: () => stop(),
    extra: (route) => {
      setupRoutes(route, clickup, {
        holdIn: p.cleared,
        protect: () => [homedir(), config.home, FACTORY_ROOT, ...db.projects.list().map((x) => x.repoPath)],
      });
      workRoutes(route, { db, log });
      stackRoutes(route, { db, secret });
      snapshotRoutes(route, { db, log, clickup, projects });
      knowledgeRoutes(route, { db, log });
      commentRoutes(route, { db, clickup, download: deps.download });
      ghRoutes(route, { dirs: { profile: p.browser, debug: p.uploadDebug } });
    },
  });
  const server = deps.listen === false ? null : listen(config.port, fetch);

  function stop(): void {
    if (!stopping) return;
    const done = stopping;
    stopping = null;
    projects.stopAll();
    runner.stop();
    dispatcher.stop();
    for (const t of timers) clearInterval(t);
    void server?.stop(true);
    db.close();
    done();
  }

  log.append({ kind: "daemon.started", source: "daemon", payload: { pid: process.pid } });
  runner.recover();
  dispatcher.drain();
  const timers = deps.loop === false ? [] : [setInterval(tick, TICK_MS), setInterval(() => {
          runner.reap();
          runner.closeFinished();
        }, REAP_MS)];
  projects.startAll();

  return { url: server ? `http://127.0.0.1:${server.port}` : null, fetch, secret, db, stop, stopped, tick, dispatcher, runner };
}

export type Daemon = ReturnType<typeof startDaemon>;
