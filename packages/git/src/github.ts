// Pushing a work's branch and its pull request through `gh`, safe to run again: an open PR for the branch is reused.
// gh and git use their own credentials (gh's config, the ssh agent); factory never sees a token.
import { git, run } from "./git.ts";

const PR_URL = /https:\/\/\S+\/pull\/\d+/;

export async function pushBranch(cwd: string, branch: string): Promise<void> {
  const r = await git(cwd, "push", "-u", "origin", `${branch}:refs/heads/${branch}`);
  if (!r.ok) throw new Error(`git push failed:\n${r.out}`);
}

// The open PR for `branch`, or null when there's none (or only a closed or merged one).
export async function openPr(gh: string, cwd: string, branch: string): Promise<string | null> {
  const r = await run([gh, "pr", "view", branch, "--json", "url,state", "-q", '.state + " " + .url'], { cwd });
  if (!r.ok) return null;
  const line = r.out.split("\n").find((l) => PR_URL.test(l)) ?? "";
  return line.startsWith("OPEN ") ? (line.match(PR_URL)?.[0] ?? null) : null;
}

export async function createPr(
  gh: string,
  cwd: string,
  o: { base: string; head: string; title: string; body: string; draft: boolean },
): Promise<string> {
  const r = await run([gh, "pr", "create", "--base", o.base, "--head", o.head, "--title", o.title, "--body", o.body, ...(o.draft ? ["--draft"] : [])], { cwd });
  const url = r.out.match(PR_URL)?.[0];
  if (!r.ok || !url) throw new Error(`gh pr create failed:\n${r.out}`);
  return url;
}
