// Pushing a work's branch and its pull request through `gh`, safe to run again: an open PR for the branch is reused.
// gh and git use their own credentials (gh's config, the ssh agent); factory never sees a token.
import { git, run } from "@factory/git";

const PR_URL = /https:\/\/\S+\/pull\/\d+/;
const REMOTE = "origin";

// The repo a remote's URL names, as gh's --repo takes it ([HOST/]OWNER/REPO), or null when it isn't one (a local path).
export function repoOfRemote(url: string): string | null {
  const u = url.trim();
  const scp = u.match(/^[\w.-]+@([^:/]+):(.+)$/);
  let host: string;
  let path: string;
  if (scp) [host, path] = [scp[1]!, scp[2]!];
  else {
    if (!/^(https?|ssh|git):\/\//.test(u)) return null;
    const parsed = new URL(u);
    [host, path] = [parsed.hostname, parsed.pathname];
  }
  const parts = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "").split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return host === "github.com" ? parts.join("/") : [host, ...parts].join("/");
}

// The repo of the remote the branch is pushed to ([HOST/]OWNER/REPO), or null when it isn't one.
export async function originRepo(cwd: string): Promise<string | null> {
  const r = await git(cwd, "remote", "get-url", REMOTE);
  return r.ok ? repoOfRemote(r.out) : null;
}

// The web page of a repo's compare view, where a PR for `head` would be opened: images are uploaded through it.
const ref = (r: string) => r.split("/").map(encodeURIComponent).join("/");
export const comparePage = (repo: string, base: string, head: string) =>
  `https://${repo.split("/").length === 3 ? repo : `github.com/${repo}`}/compare/${ref(base)}...${ref(head)}?expand=1`;

// --repo for that remote, so gh opens the PR there and doesn't guess from the other remotes (it prefers one named
// upstream).
async function repoArgs(cwd: string): Promise<string[]> {
  const repo = await originRepo(cwd);
  return repo ? ["--repo", repo] : [];
}

export async function pushBranch(cwd: string, branch: string): Promise<void> {
  const r = await git(cwd, "push", "-u", REMOTE, `${branch}:refs/heads/${branch}`);
  if (!r.ok) throw new Error(`git push failed:\n${r.out}`);
}

// The open PR for `branch`, or null when there's none (or only a closed or merged one).
export async function openPr(gh: string, cwd: string, branch: string): Promise<string | null> {
  const r = await run([gh, "pr", "view", branch, "--json", "url,state", "-q", '.state + " " + .url', ...(await repoArgs(cwd))], { cwd });
  if (!r.ok) return null;
  const line = r.out.split("\n").find((l) => PR_URL.test(l)) ?? "";
  return line.startsWith("OPEN ") ? (line.match(PR_URL)?.[0] ?? null) : null;
}

// A PR's state as gh has it: OPEN, CLOSED or MERGED; null when gh can't tell.
export async function prState(gh: string, cwd: string, url: string): Promise<"OPEN" | "CLOSED" | "MERGED" | null> {
  const r = await run([gh, "pr", "view", url, "--json", "state", "-q", ".state"], { cwd });
  const s = r.out.trim().split("\n").at(-1) ?? "";
  return r.ok && (s === "OPEN" || s === "CLOSED" || s === "MERGED") ? s : null;
}

export async function createPr(
  gh: string,
  cwd: string,
  o: { base: string; head: string; title: string; body: string; draft: boolean },
): Promise<string> {
  const r = await run([gh, "pr", "create", "--base", o.base, "--head", o.head, "--title", o.title, "--body", o.body, ...(o.draft ? ["--draft"] : []), ...(await repoArgs(cwd))], { cwd });
  const url = r.out.match(PR_URL)?.[0];
  if (!r.ok || !url) throw new Error(`gh pr create failed:\n${r.out}`);
  return url;
}
