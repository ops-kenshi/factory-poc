// Starting an agent run and telling how it's doing. The daemon's runner uses a Launcher; tests use a fake one.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeArgs, type ClaudeRun, readExitCode } from "./claude.ts";
import { writeRunScript } from "./run-script.ts";
import { hasSession, killSession, listSessions, newSession } from "./tmux.ts";

export interface AgentSpec {
  dir: string;
  cwd: string;
  title: string;
  session: string;
  prompt: string;
  systemPrompt: string;
  // Folders put before the daemon's PATH.
  path?: string[];
  claude: Omit<ClaudeRun, "claude" | "systemPromptFile" | "settingsFile"> & { settings?: unknown };
  // The earlier run whose conversation `claude.resume` names, kept with the run for the TUI.
  continues?: { runId: string; copy: boolean };
}

export type RunState = { state: "running" } | { state: "exited"; exitCode: number } | { state: "lost" };

export interface Launcher {
  start(spec: AgentSpec): Promise<{ tmuxSession: string }>;
  state(dir: string, tmuxSession: string | null): RunState;
  kill(tmuxSession: string): void;
  // The sessions it has open, finished ones included (remain-on-exit), so they can be closed later.
  sessions?(): string[];
}

export class TmuxLauncher implements Launcher {
  constructor(private o: { claude: string; tmux: string; bun: string; path: string }) {}

  async start(spec: AgentSpec): Promise<{ tmuxSession: string }> {
    mkdirSync(spec.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(spec.dir, "prompt.md"), spec.prompt);
    writeFileSync(join(spec.dir, "system.md"), spec.systemPrompt);
    let settingsFile: string | undefined;
    if (spec.claude.settings) {
      settingsFile = join(spec.dir, "settings.json");
      writeFileSync(settingsFile, JSON.stringify(spec.claude.settings, null, 2));
    }
    const { settings: _, ...rest } = spec.claude;
    const argv = claudeArgs({ ...rest, claude: this.o.claude, systemPromptFile: join(spec.dir, "system.md"), settingsFile });
    const script = writeRunScript({ dir: spec.dir, cwd: spec.cwd, argv, bun: this.o.bun, path: [...(spec.path ?? []), this.o.path].join(":"), title: spec.title });
    const r = newSession(this.o.tmux, spec.session, spec.dir, ["sh", script]);
    if (!r.ok) throw new Error(`tmux couldn't start the run: ${r.error}`);
    return { tmuxSession: spec.session };
  }

  // Exited once the script wrote its exit code; lost when its session is gone without one.
  state(dir: string, tmuxSession: string | null): RunState {
    const code = readExitCode(dir);
    if (code !== null) return { state: "exited", exitCode: code };
    if (tmuxSession && hasSession(this.o.tmux, tmuxSession)) return { state: "running" };
    // The code may have landed between the two checks.
    const late = readExitCode(dir);
    return late !== null ? { state: "exited", exitCode: late } : { state: "lost" };
  }

  kill(tmuxSession: string): void {
    killSession(this.o.tmux, tmuxSession);
  }

  sessions(): string[] {
    return listSessions(this.o.tmux);
  }
}
