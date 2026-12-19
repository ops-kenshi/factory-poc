// `<alias> cmd daemon …`, `project …` and `api …`.
import { AGENT_JOB_TYPES, codeVersion, type FactoryEvent, type Job, type MachineConfig, type Project, statePaths } from "@factory/core";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ago, isStale, start, stop } from "../service.ts";
import { type Command, type Ctx, done, Failed, table, type Thing, UsageError, when } from "./kit.ts";

const ROOT = resolve(import.meta.dir, "../../../..");
const SETTLE_MS = 120_000;
const KEEP = 5;

/** Copies the db (the daemon must be stopped) and returns where to; only the newest few copies are kept. */
export function backupDb(config: Pick<MachineConfig, "home">, keep = KEEP): string | null {
  const p = statePaths(config.home);
  if (!existsSync(p.db)) return null;
  mkdirSync(p.backups, { recursive: true, mode: 0o700 });
  const to = join(p.backups, `factory-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
  // The -wal holds writes not in the db file yet, when the daemon didn't close cleanly.
  for (const end of ["", "-wal"]) {
    if (!existsSync(p.db + end)) continue;
    copyFileSync(p.db + end, to + end);
    chmodSync(to + end, 0o600);
  }
  const all = readdirSync(p.backups).filter((f) => /^factory-[\dTZ-]+\.db$/.test(f)).sort();
  for (const f of all.slice(0, -keep)) for (const end of ["", "-wal"]) rmSync(join(p.backups, f + end), { force: true });
  return to;
}

export interface ReloadDeps {
  // Runs a check in factory's repo.
  check: (argv: string[]) => Promise<{ ok: boolean; output: string }>;
  stop: (config: MachineConfig) => Promise<number>;
  start: (config: MachineConfig) => Promise<number>;
  settleMs: number;
  which: (name: string) => string | null;
}

const real: ReloadDeps = {
  async check(argv) {
    const p = Bun.spawn([process.execPath, ...argv.slice(1)], { cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { ok: code === 0, output: `${out}\n${err}`.trim() };
  },
  stop,
  start,
  settleMs: SETTLE_MS,
  which: (name) => Bun.which(name),
};

// Work the daemon does itself would be cut off by a restart; Claude's runs are in tmux and carry on.
async function inDaemon(c: Ctx): Promise<Job[]> {
  const projects = await c.client.get<Project[]>("/projects");
  const jobs = await Promise.all(projects.map((p) => c.client.get<Job[]>(`/projects/${p.id}/jobs?limit=100`)));
  return jobs.flat().filter((j) => j.state === "leased" && !AGENT_JOB_TYPES.includes(j.type));
}

// start and stop print for a person: kept off stdout, which is the result's.
async function quietly<T>(progress: (l: string) => void, fn: () => Promise<T>): Promise<T> {
  const { log } = console;
  console.log = (...a: unknown[]) => progress(a.join(" "));
  try {
    return await fn();
  } finally {
    console.log = log;
  }
}

/** Loads the checkout's code into the daemon, if it passes its checks; until it has stopped, the old one keeps going. */
export const reload = (deps: ReloadDeps = real): Command => ({
  says: "load factory's edited code: typecheck and tests first, then a backup and a restart",
  options: ["skip-tests", "force"],
  async run(c) {
    const { config, progress } = c.env;
    const before = await c.client.health();
    if (before && !isStale(before) && !c.flag("force")) return done("It runs this code already (--force restarts it anyway)", { reloaded: false });
    // The new daemon gets this command's PATH, which may be shorter than your terminal's.
    const missing = ["claude", "tmux", "gh"].filter((x) => !deps.which(x));
    if (missing.length) throw new Failed(`${missing.join(", ")} can't be found on this command's PATH, so a daemon started from here couldn't run works. Nothing was changed`);
    const checks = [["bun", "run", "typecheck"], ...(c.flag("skip-tests") ? [] : [["bun", "test"]])];
    for (const argv of checks) {
      progress(`${argv.join(" ")}…`);
      const r = await deps.check(argv);
      if (!r.ok) throw new Failed(`\`${argv.join(" ")}\` failed, so the daemon wasn't touched:\n${r.output.split("\n").filter((l) => !l.startsWith("(pass)")).slice(-80).join("\n")}`);
    }
    const until = Date.now() + deps.settleMs;
    for (let busy = await inDaemon(c); busy.length; busy = await inDaemon(c)) {
      if (Date.now() >= until) {
        if (c.flag("force")) break;
        throw new Failed(`Still running in the daemon: ${busy.map((j) => j.type).join(", ")}. Nothing was changed; try again later, or --force cuts it off (it's retried)`);
      }
      progress(`waiting for ${busy.map((j) => j.type).join(", ")}…`);
      await Bun.sleep(2000);
    }
    if (await quietly(progress, () => deps.stop(config))) throw new Failed("The daemon didn't stop; it still runs the old code");
    const backup = backupDb(config);
    const saved = backup ? ` The db from before: ${backup}` : "";
    if (await quietly(progress, () => deps.start(config))) throw new Failed(`The new code didn't start (see above).${saved}`);
    const after = await c.client.health();
    if (!after || after.code !== codeVersion()) throw new Failed(`The daemon answers, but not with this checkout's code (was it edited meanwhile?).${saved}`);
    return done(`Reloaded: pid ${after.pid}, code ${after.code}.${saved}`, { reloaded: true, ...after, backup });
  },
});

export const daemon: Thing = {
  status: {
    says: "is it up, on which code, and what's running",
    async run(c) {
      const h = (await c.client.health())!;
      const busy = (await Promise.all((await c.client.get<Project[]>("/projects")).map(async (p) => ({ p, jobs: await c.client.get<Job[]>(`/projects/${p.id}/jobs?limit=100`) })))).flatMap(({ p, jobs }) =>
        jobs.filter((j) => ["leased", "queued", "waiting"].includes(j.state)).map((j) => ({ project: p.name, type: j.type, state: j.state })),
      );
      const stale = isStale(h);
      const text = [`pid ${h.pid}, started ${ago(h.startedAt)}`, stale ? "runs older code than this checkout (`daemon reload` loads it)" : "runs this checkout's code", table(busy.map((b) => [b.project, b.type, b.state]), "no jobs open")].join("\n");
      return { data: { ...h, stale, jobs: busy }, text };
    },
  },
  reload: reload(),
  events: {
    says: "the newest events, newest first",
    options: ["limit=", "all"],
    async run(c) {
      const q = new URLSearchParams({ last: String(c.number("limit", 30)), ...(c.flag("all") ? {} : { project: (await c.project()).id }) });
      const events = await c.client.get<FactoryEvent[]>(`/events?${q}`);
      return { data: events, text: table(events.map((e) => [String(e.seq), when(e.at), e.kind, e.source, JSON.stringify(e.payload).slice(0, 160)]), "No events") };
    },
  },
};

// The sign-in waits for a person, up to 5 minutes.
const SIGN_IN_MS = 330_000;

export const gh: Thing = {
  login: {
    says: "sign into GitHub in a browser window, for uploading the images in factory's PRs",
    async run(c) {
      c.env.progress("Sign into GitHub in the browser window that opens (up to 5 minutes)…");
      await c.client.post("/gh/login", {}, SIGN_IN_MS);
      return done("Signed into GitHub for image uploads", { signedIn: true });
    },
  },
  logout: {
    says: "forget that sign-in: deletes its browser profile",
    async run(c) {
      const r = await c.client.post<{ signedOut: boolean }>("/gh/logout", {});
      return done(r.signedOut ? "Signed out: the browser profile is deleted" : "It wasn't signed in", r);
    },
  },
};

export const project: Thing = {
  list: {
    says: "the projects",
    async run(c) {
      const all = await c.client.get<Project[]>("/projects");
      return { data: all, text: table(all.map((p) => [p.name, p.repoPath, p.id]), "No projects") };
    },
  },
  show: {
    says: "the project commands act on from here",
    async run(c) {
      const p = await c.project();
      return { data: p, text: [p.name, p.repoPath, p.repoUrl ?? "", p.id].filter(Boolean).join("\n") };
    },
  },
};

const API_MS = 120_000;
export const api: Command = {
  args: "<METHOD> <path> [json]",
  says: "any route of the daemon's API; - reads the JSON from stdin",
  async run(c) {
    const [method, path, given] = c.at as [string, string, string?];
    if (!path.startsWith("/")) throw new UsageError("The path starts with /, e.g. /projects");
    let body: unknown;
    if (given !== undefined) {
      try {
        body = JSON.parse(given === "-" ? await c.env.stdin() : given);
      } catch {
        throw new UsageError("That isn't valid JSON");
      }
    }
    const call = {
      GET: () => c.client.get<unknown>(path, API_MS),
      POST: () => c.client.post<unknown>(path, body, API_MS),
      PATCH: () => c.client.patch<unknown>(path, body ?? {}, API_MS),
      DELETE: () => c.client.del<unknown>(path, API_MS),
    }[method.toUpperCase()];
    if (!call) throw new UsageError("METHOD is GET, POST, PATCH or DELETE");
    if (path.startsWith("/events/stream")) throw new UsageError("That one never ends: use `daemon events`");
    const data = await call();
    return { data, text: JSON.stringify(data, null, 2) };
  },
};
