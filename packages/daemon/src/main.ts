// factory daemon run | stop | status
//
// One daemon per FACTORY_HOME. It outlives the terminal that started it (SIGHUP is ignored); `stop` ends it.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readSecret } from "./auth.ts";
import { type DaemonConfig, loadConfig, paths } from "./config.ts";
import { startDaemon } from "./daemon.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const runningPid = (config: DaemonConfig): number | null => {
  const file = paths(config.home).pid;
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, "utf8").trim());
  return pid && alive(pid) ? pid : null;
};

async function call(config: DaemonConfig, method: string, path: string): Promise<Response> {
  const secret = readSecret(paths(config.home).auth) ?? "";
  return fetch(`http://127.0.0.1:${config.port}${path}`, { method, headers: { authorization: `Bearer ${secret}` } });
}

async function run(config: DaemonConfig): Promise<void> {
  const pid = runningPid(config);
  if (pid) {
    console.error(`factory daemon is already running (pid ${pid})`);
    process.exit(1);
  }
  const daemon = startDaemon(config);
  const pidFile = paths(config.home).pid;
  writeFileSync(pidFile, `${process.pid}\n`);
  console.log(`factory daemon ${process.pid} on ${daemon.url} (home ${config.home})`);

  process.on("SIGHUP", () => {});
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => daemon.stop());
  await daemon.stopped;
  rmSync(pidFile, { force: true });
  console.log("factory daemon stopped");
  process.exit(0);
}

async function stop(config: DaemonConfig): Promise<void> {
  const pid = runningPid(config);
  if (!pid) return console.log("factory daemon is not running");
  try {
    await call(config, "POST", "/daemon/stop");
  } catch {
    process.kill(pid, "SIGTERM");
  }
  for (let i = 0; i < 50 && alive(pid); i++) await Bun.sleep(100);
  console.log(alive(pid) ? `factory daemon ${pid} did not stop` : "factory daemon stopped");
}

async function status(config: DaemonConfig): Promise<void> {
  try {
    const health = await (await call(config, "GET", "/health")).json();
    console.log(JSON.stringify(health));
  } catch {
    console.log("factory daemon is not running");
    process.exitCode = 1;
  }
}

const config = loadConfig();
const command = process.argv[2] ?? "run";
const commands: Record<string, (c: DaemonConfig) => Promise<void>> = { run, stop, status };
const fn = commands[command];
if (!fn) {
  console.error("usage: factory daemon run | stop | status");
  process.exit(2);
}
await fn(config);
