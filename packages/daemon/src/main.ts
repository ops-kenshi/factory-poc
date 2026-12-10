// Runs the daemon in the foreground: `just daemon`, or in the background through `<alias> start` (which sends its
// output to ~/.factory/daemon.log). One daemon per state dir; SIGHUP is ignored so it outlives the terminal that
// started it. `<alias> stop` ends it.
import { loadConfig, statePaths } from "@factory/core";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { startDaemon } from "./daemon.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const config = loadConfig();
const pidFile = statePaths(config.home).pid;
const running = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
if (running && running !== process.pid && alive(running)) {
  console.error(`factory daemon is already running (pid ${running})`);
  process.exit(1);
}

const daemon = startDaemon(config);
writeFileSync(pidFile, `${process.pid}\n`);
console.log(`${new Date().toISOString()} factory daemon ${process.pid} on ${daemon.url} (state ${config.home})`);

process.on("SIGHUP", () => {});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => daemon.stop());
await daemon.stopped;
rmSync(pidFile, { force: true });
console.log(`${new Date().toISOString()} factory daemon stopped`);
process.exit(0);
