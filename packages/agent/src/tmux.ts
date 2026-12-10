// factory's own tmux server (`tmux -L factory`), with agent/tmux.conf, where agent runs live so you can attach.
import { resolve } from "node:path";

export const TMUX_SOCKET = "factory";
export const TMUX_CONF = resolve(import.meta.dir, "../tmux.conf");

const base = (tmux: string) => [tmux, "-L", TMUX_SOCKET, "-f", TMUX_CONF];

// tmux session names can't hold "." or ":".
export const sessionName = (s: string) => s.replace(/[.:\s]+/g, "-").slice(0, 60);

export function newSession(tmux: string, name: string, cwd: string, command: string[]): { ok: boolean; error: string } {
  const r = Bun.spawnSync([...base(tmux), "new-session", "-d", "-s", name, "-x", "200", "-y", "50", "-c", cwd, ...command], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, TMUX: "" },
  });
  return { ok: r.exitCode === 0, error: r.stderr.toString().trim() };
}

export function hasSession(tmux: string, name: string): boolean {
  return Bun.spawnSync([...base(tmux), "has-session", "-t", `=${name}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

// The sessions on factory's socket (none when its server isn't running).
export function listSessions(tmux: string): string[] {
  const r = Bun.spawnSync([...base(tmux), "list-sessions", "-F", "#{session_name}"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  return r.exitCode === 0 ? r.stdout.toString().split("\n").filter(Boolean) : [];
}

export function killSession(tmux: string, name: string): void {
  Bun.spawnSync([...base(tmux), "kill-session", "-t", `=${name}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

// The argv the TUI runs (with its renderer suspended) to watch a run; `env -u TMUX` so it works inside your own tmux.
export const attachArgv = (tmux: string, name: string) => ["env", "-u", "TMUX", ...base(tmux), "attach-session", "-t", `=${name}`];
