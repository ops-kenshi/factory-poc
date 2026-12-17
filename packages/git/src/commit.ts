// What the daemon does in a work's checkout around an agent stage: note HEAD before, undo any commit Claude made
// (keeping its changes), then commit everything itself, never the files copied in from the main checkout.
import { git } from "./git.ts";

export async function headSha(cwd: string): Promise<string> {
  const r = await git(cwd, "rev-parse", "HEAD");
  if (!r.ok) throw new Error(`git rev-parse HEAD failed: ${r.out}`);
  return r.out;
}

// If HEAD moved past `sha` (Claude committed), moves it back and keeps the changes staged. True when it moved.
export async function undoCommitsSince(cwd: string, sha: string): Promise<boolean> {
  if ((await headSha(cwd)) === sha) return false;
  const r = await git(cwd, "reset", "--soft", sha);
  if (!r.ok) throw new Error(`git reset --soft failed: ${r.out}`);
  return true;
}

// Stages everything but `exclude` (paths relative to the checkout) and commits it. Null when there was nothing to
// commit. Hooks run as for any commit; a failing hook fails the commit.
export async function commitAll(cwd: string, message: string, exclude: string[] = []): Promise<string | null> {
  const add = await git(cwd, "add", "-A");
  if (!add.ok) throw new Error(`git add failed: ${add.out}`);
  for (const path of exclude) await git(cwd, "reset", "-q", "--", path);
  if ((await git(cwd, "diff", "--cached", "--quiet")).ok) return null;
  const c = await git(cwd, "commit", "-q", "-m", message);
  if (!c.ok) throw new Error(`git commit failed:\n${c.out}`);
  return headSha(cwd);
}

// `git diff --stat` from where the branch left `base` to the working tree.
export async function diffStat(cwd: string, base: string): Promise<string> {
  const mb = await git(cwd, "merge-base", base, "HEAD");
  const r = await git(cwd, "diff", "--stat", mb.ok ? mb.out : base);
  return r.ok ? r.out : "";
}

// Whether the branch has commits that change something since it left `base`. Uncommitted files don't count: the ones
// copied into a worktree are there from the start.
export async function committedSince(cwd: string, base: string): Promise<boolean> {
  const mb = await git(cwd, "merge-base", base, "HEAD");
  return !(await git(cwd, "diff", "--quiet", mb.ok ? mb.out : base, "HEAD")).ok;
}
