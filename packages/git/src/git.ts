// Running git (and shell hooks) without a terminal: no prompts, no pager, output captured.

export interface Run {
  ok: boolean;
  code: number;
  out: string;
  ms: number;
}

const QUIET = { GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat" };

export async function run(cmd: string[], o: { cwd?: string; env?: Record<string, string> } = {}): Promise<Run> {
  const began = performance.now();
  try {
    const p = Bun.spawn(cmd, {
      cwd: o.cwd,
      env: { ...process.env, ...QUIET, ...o.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { ok: code === 0, code, out: `${out}${err}`.trim(), ms: Math.round(performance.now() - began) };
  } catch (err) {
    return { ok: false, code: 127, out: err instanceof Error ? err.message : String(err), ms: Math.round(performance.now() - began) };
  }
}

export const git = (cwd: string, ...args: string[]) => run(["git", ...args], { cwd });

// A shell command (a hook such as the worktree setup), run with sh -c.
export const shell = (command: string, cwd: string, env: Record<string, string> = {}) => run(["sh", "-c", command], { cwd, env });
