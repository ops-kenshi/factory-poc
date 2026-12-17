// The daemon as a background service, like `colima start`: start does its checks, launches the daemon detached
// (output to ~/.factory/daemon.log), waits until it answers, prints a summary, and gives the terminal back.
// Everything after launch goes through the daemon's HTTP API.
import { codeVersion, configPath, daemonClient, type Health, type MachineConfig, type Project, statePaths, type SyncState } from "@factory/core";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const DAEMON_MAIN = resolve(import.meta.dir, "../../daemon/src/main.ts");
const START_TIMEOUT_MS = 20_000;

export const BOLD = (s: string) => `\x1b[1m${s}\x1b[22m`;
export const DIM = (s: string) => `\x1b[2m${s}\x1b[22m`;
const GREEN = (s: string) => `\x1b[32m${s}\x1b[39m`;
const AMBER = (s: string) => `\x1b[33m${s}\x1b[39m`;
const RED = (s: string) => `\x1b[31m${s}\x1b[39m`;

const ok = (what: string, detail = "") => console.log(`  ${GREEN("✓")} ${what.padEnd(10)}${DIM(detail)}`);
const warn = (what: string, detail: string) => console.log(`  ${AMBER("!")} ${what.padEnd(10)}${detail}`);
const bad = (what: string, detail: string) => console.log(`  ${RED("✗")} ${what.padEnd(10)}${detail}`);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it's there, but this process may not signal it (a sandbox).
    return (err as { code?: string }).code === "EPERM";
  }
};

const pidOf = (config: MachineConfig): number | null => {
  const file = statePaths(config.home).pid;
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, "utf8").trim());
  return pid && alive(pid) ? pid : null;
};

/** Why nothing answers on the daemon's port. */
export function unreachable(config: MachineConfig): string {
  const pid = pidOf(config);
  return pid
    ? `can't reach the daemon (pid ${pid}) on port ${config.port}: if this runs in a sandbox, it may block the connection`
    : `not running · \`${config.alias} start\` starts it`;
}

export const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};

// One line per project: its last sync.
async function projectLines(config: MachineConfig): Promise<void> {
  const client = daemonClient(config);
  const projects = await client.get<Project[]>("/projects");
  if (!projects.length) {
    warn("projects", `none yet: \`${config.alias}\` onboards one`);
    return;
  }
  for (const p of projects) {
    const s = await client.get<SyncState>(`/projects/${p.id}/sync`);
    if (s.lastError) bad(p.name, `sync failed: ${s.lastError}`);
    else if (s.lastFinishedAt) ok(p.name, `synced ${ago(s.lastFinishedAt)}`);
    else ok(p.name, "first sync running");
  }
}

// A daemon started before the checkout's code last changed: it lacks newer routes and fixes until restarted.
export const isStale = (h: Health) => h.code !== codeVersion();
const staleNote = (config: MachineConfig) => warn("daemon", `running older code than this checkout · \`${config.alias} restart\` loads the new code`);

export async function start(config: MachineConfig): Promise<number> {
  const client = daemonClient(config);
  const paths = statePaths(config.home);
  console.log(BOLD(`${config.alias} start`));
  ok("config", configPath());

  const health = await client.health();
  if (health) {
    ok("daemon", `already running · pid ${health.pid} · ${client.url}`);
    if (isStale(health)) staleNote(config);
    await projectLines(config);
    return 0;
  }
  if (existsSync(paths.pid) && !pidOf(config)) rmSync(paths.pid, { force: true });
  const stray = pidOf(config);
  if (stray) {
    bad("daemon", unreachable(config));
    console.log(DIM(`    → \`${config.alias} stop\`, or kill ${stray}`));
    return 1;
  }

  mkdirSync(config.home, { recursive: true, mode: 0o700 });
  const log = openSync(paths.log, "a");
  const child = Bun.spawn([process.execPath, DAEMON_MAIN], {
    cwd: resolve(import.meta.dir, "../../.."),
    stdin: "ignore",
    stdout: log,
    stderr: log,
    detached: true,
  });
  child.unref();
  closeSync(log);

  const began = Date.now();
  const frames = ["|", "/", "-", "\\"];
  let up = null;
  for (let i = 0; Date.now() - began < START_TIMEOUT_MS; i++) {
    process.stdout.write(`\r  ${frames[i % 4]} daemon    ${DIM("starting…")}`);
    up = await client.health(500);
    if (up || child.exitCode !== null) break;
    await Bun.sleep(150);
  }
  process.stdout.write("\r\x1b[2K");
  if (!up) {
    bad("daemon", child.exitCode !== null ? `exited (${child.exitCode})` : `no answer after ${START_TIMEOUT_MS / 1000}s`);
    const tail = readFileSync(paths.log, "utf8").trimEnd().split("\n").slice(-8);
    for (const line of tail) console.log(DIM(`    ${line}`));
    console.log(DIM(`    → full log: ${paths.log}`));
    return 1;
  }
  ok("daemon", `pid ${up.pid} · ${client.url} · started in ${((Date.now() - began) / 1000).toFixed(1)}s`);
  ok("logs", paths.log);
  await projectLines(config);
  console.log(DIM(`\n${config.alias} status · ${config.alias} logs -f · ${config.alias} stop`));
  return 0;
}

export async function stop(config: MachineConfig): Promise<number> {
  const client = daemonClient(config);
  console.log(BOLD(`${config.alias} stop`));
  const health = await client.health();
  const pid = health?.pid ?? pidOf(config);
  if (!pid) {
    ok("daemon", "not running");
    return 0;
  }
  try {
    await client.post("/daemon/stop");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      bad("daemon", unreachable(config));
      return 3;
    }
  }
  for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(100);
  if (alive(pid)) {
    bad("daemon", `pid ${pid} is still running`);
    return 1;
  }
  ok("daemon", `stopped (pid ${pid})`);
  return 0;
}

export async function status(config: MachineConfig): Promise<number> {
  const client = daemonClient(config);
  const health = await client.health();
  if (!health) {
    bad("daemon", unreachable(config));
    return pidOf(config) ? 3 : 1;
  }
  ok("daemon", `running · pid ${health.pid} · ${client.url} · up ${ago(health.startedAt).replace(" ago", "")}`);
  if (isStale(health)) staleNote(config);
  ok("logs", statePaths(config.home).log);
  await projectLines(config);
  return 0;
}

export function logs(config: MachineConfig, follow: boolean): number {
  const file = statePaths(config.home).log;
  if (!existsSync(file)) {
    console.log(DIM(`no log yet (${file})`));
    return 0;
  }
  return Bun.spawnSync(["tail", "-n", "50", ...(follow ? ["-f"] : []), file], { stdio: ["inherit", "inherit", "inherit"] }).exitCode ?? 0;
}
