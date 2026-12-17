// Worktrees: one checkout per work beside the main one, so works run without switching anything under anyone.
// Ported from cards-gh's worktrees.py. A new worktree has none of the main checkout's untracked files, so the
// project's copy globs (.env and the like) are copied in, then its setup command runs there.
import { cpSync, existsSync, mkdirSync, readFileSync, appendFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { git, shell } from "./git.ts";

export const WORKTREES_DIR = ".worktrees";

export interface WorktreeOptions {
  // Empty: <root>/.worktrees
  dir: string;
  copy: string[];
  setup: string;
  teardown: string;
  // More environment for the setup and teardown commands.
  env?: Record<string, string>;
}

export interface Step {
  name: string;
  ok: boolean;
  ms: number;
  output: string;
}

export class WorktreeError extends Error {
  constructor(
    message: string,
    readonly steps: Step[] = [],
  ) {
    super(message);
  }
}

export const worktreesDir = (root: string, dir: string) => (dir ? resolve(root, dir) : join(root, WORKTREES_DIR));

// What a hook is told about the worktree it runs for.
export const hookEnv = (root: string, path: string, branch: string) => ({
  FACTORY_WORKTREE: path,
  FACTORY_MAIN: root,
  FACTORY_BRANCH: branch,
});

// Keeps a worktrees dir inside the repo out of git's sight, in the repo's own exclude file (nothing to commit).
async function exclude(root: string, dir: string): Promise<void> {
  const rel = relative(root, dir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return;
  const r = await git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
  if (!r.ok) return;
  const line = `/${rel}/`;
  if (existsSync(r.out) && readFileSync(r.out, "utf8").split("\n").includes(line)) return;
  mkdirSync(dirname(r.out), { recursive: true });
  appendFileSync(r.out, `${line}\n`);
}

// Copies the files matching `globs` from the main checkout into the worktree, leaving any it already has.
export function copyFiles(root: string, path: string, globs: string[]): string[] {
  const copied: string[] = [];
  for (const pattern of globs) {
    for (const rel of new Bun.Glob(pattern).scanSync({ cwd: root, dot: true, onlyFiles: false, followSymlinks: false })) {
      if (rel.split("/")[0] === WORKTREES_DIR) continue;
      const target = join(path, rel);
      if (existsSync(target)) continue;
      mkdirSync(dirname(target), { recursive: true });
      cpSync(join(root, rel), target, { recursive: true, verbatimSymlinks: true });
      copied.push(rel);
    }
  }
  return copied;
}

// Creates a worktree for `branch` (made from `base` when it doesn't exist) at <dir>/<name>, copies the files in,
// and runs the setup command there. Returns the steps with their times.
export async function addWorktree(
  root: string,
  o: WorktreeOptions & { branch: string; base?: string; name: string },
): Promise<{ path: string; steps: Step[]; copied: string[] }> {
  const dir = worktreesDir(root, o.dir);
  const path = join(dir, o.name);
  const steps: Step[] = [];
  mkdirSync(dir, { recursive: true });
  await exclude(root, dir);

  const exists = (await git(root, "show-ref", "--verify", "--quiet", `refs/heads/${o.branch}`)).ok;
  const add = exists
    ? await git(root, "worktree", "add", path, o.branch)
    : await git(root, "worktree", "add", "-b", o.branch, path, ...(o.base ? [o.base] : []));
  steps.push({ name: "git worktree add", ok: add.ok, ms: add.ms, output: add.out });
  if (!add.ok) throw new WorktreeError(`Couldn't create the worktree:\n${add.out}`, steps);

  const began = performance.now();
  const copied = copyFiles(root, path, o.copy);
  steps.push({ name: "copy files", ok: true, ms: Math.round(performance.now() - began), output: copied.join("\n") });

  if (o.setup.trim()) {
    const setup = await shell(o.setup, path, { ...hookEnv(root, path, o.branch), ...o.env });
    steps.push({ name: "setup", ok: setup.ok, ms: setup.ms, output: setup.out });
    if (!setup.ok) throw new WorktreeError(`The setup command failed (exit ${setup.code})`, steps);
  }
  return { path, steps, copied };
}

// Runs the teardown command, then removes the worktree (its branch stays unless `deleteBranch`).
export async function removeWorktree(
  root: string,
  path: string,
  o: { teardown?: string; env?: Record<string, string>; branch?: string; deleteBranch?: boolean } = {},
): Promise<Step[]> {
  const steps: Step[] = [];
  if (o.teardown?.trim() && existsSync(path)) {
    const t = await shell(o.teardown, path, { ...hookEnv(root, path, o.branch ?? ""), ...o.env });
    steps.push({ name: "teardown", ok: t.ok, ms: t.ms, output: t.out });
  }
  // --force: git counts the copied files as changes.
  const r = await git(root, "worktree", "remove", "--force", path);
  steps.push({ name: "git worktree remove", ok: r.ok, ms: r.ms, output: r.out });
  if (!r.ok && existsSync(path)) {
    rmSync(path, { recursive: true, force: true });
    await git(root, "worktree", "prune");
  }
  if (o.deleteBranch && o.branch) {
    const d = await git(root, "branch", "-D", o.branch);
    steps.push({ name: "delete branch", ok: d.ok, ms: d.ms, output: d.out });
  }
  return steps;
}

// Onboarding's "Try it": creates a throwaway worktree the way a work would get one, times it, then removes it.
// `ms` is the time to a ready worktree (add + copy + setup), measured against the 30 s target.
export async function tryWorktree(
  root: string,
  o: WorktreeOptions & { base?: string },
): Promise<{ ok: boolean; ms: number; steps: Step[]; error?: string }> {
  const stamp = Date.now().toString(36);
  const branch = `factory/try-${stamp}`;
  let path = join(worktreesDir(root, o.dir), `factory-try-${stamp}`);
  let steps: Step[] = [];
  let error: string | undefined;
  try {
    const r = await addWorktree(root, { ...o, branch, name: `factory-try-${stamp}` });
    path = r.path;
    steps = r.steps;
  } catch (err) {
    steps = err instanceof WorktreeError ? err.steps : [];
    error = err instanceof Error ? err.message : String(err);
  }
  const ms = steps.reduce((n, s) => n + s.ms, 0);
  const cleanup = await removeWorktree(root, path, { teardown: o.teardown, env: o.env, branch, deleteBranch: true });
  return { ok: !error, ms, steps: [...steps, ...cleanup], error };
}
