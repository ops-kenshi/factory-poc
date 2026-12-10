// Looking at a repo for onboarding: is it one, where is its root, its remote, its base branch, and a guess at its
// test command. And cloning one from a URL.
import type { ClonePlan } from "@factory/core";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { git, run } from "./git.ts";

export interface RepoInfo {
  path: string;
  root: string;
  remoteUrl: string | null;
  // From origin/HEAD, else main or master, else the current branch.
  baseBranch: string | null;
  branch: string | null;
  testCommand: string | null;
}

export class RepoError extends Error {}

export async function inspectRepo(path: string): Promise<RepoInfo> {
  const abs = resolve(path);
  if (!existsSync(abs)) throw new RepoError(`${abs} doesn't exist`);
  const top = await git(abs, "rev-parse", "--show-toplevel");
  if (!top.ok) throw new RepoError(`${abs} isn't a git repo`);
  const root = top.out;
  const remote = await git(root, "remote", "get-url", "origin");
  const branch = await git(root, "symbolic-ref", "--quiet", "--short", "HEAD");
  return {
    // Symlinks resolved, as git's root is, so the two compare.
    path: realpathSync(abs),
    root,
    remoteUrl: remote.ok ? remote.out : null,
    baseBranch: await baseBranch(root),
    branch: branch.ok ? branch.out : null,
    testCommand: guessTestCommand(root),
  };
}

export async function baseBranch(root: string): Promise<string | null> {
  const head = await git(root, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD");
  if (head.ok && head.out.startsWith("origin/")) return head.out.slice("origin/".length);
  for (const name of ["main", "master"]) {
    if ((await git(root, "show-ref", "--verify", "--quiet", `refs/heads/${name}`)).ok) return name;
    if ((await git(root, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${name}`)).ok) return name;
  }
  const current = await git(root, "symbolic-ref", "--quiet", "--short", "HEAD");
  return current.ok ? current.out : null;
}

// The ref a new work branches from: origin/<base> when the remote has it, else the local branch.
export async function baseRef(root: string, base: string): Promise<string> {
  return (await git(root, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${base}`)).ok ? `origin/${base}` : base;
}

// The folder `git clone <url>` would make: the URL's last part, without .git.
export function cloneName(url: string): string {
  const name = basename(url.replace(/[/:]+$/, "").replace(/^.*[/:]/, "")).replace(/\.git$/, "");
  if (!name || name === "." || name === "..") throw new RepoError(`Can't tell the repo's name from ${url}`);
  return name;
}

export { looksLikeGitUrl } from "@factory/core";

// Clones `url` into `<parent>/<name>`. Returns the new checkout's path.
// Where cloning `url` into `folder` puts the repo (see ClonePlan).
export function clonePlan(url: string, folder: string): ClonePlan {
  const dir = resolve(folder);
  const exists = existsSync(dir);
  if (exists && !statSync(dir).isDirectory()) throw new RepoError(`${dir} is a file, not a folder`);
  if (!exists || readdirSync(dir).length === 0) return { path: dir, into: "folder", folderExists: exists };
  const path = join(dir, cloneName(url));
  if (existsSync(path)) throw new RepoError(`${path} already exists`);
  return { path, into: "new", folderExists: true };
}

// Clones `url` into exactly `path` (missing or empty), making its parent folders if needed.
export async function cloneRepo(url: string, path: string): Promise<{ path: string; output: string; ms: number }> {
  const dir = resolve(path);
  if (existsSync(dir) && (!statSync(dir).isDirectory() || readdirSync(dir).length > 0)) throw new RepoError(`${dir} already exists and isn't an empty folder`);
  mkdirSync(dirname(dir), { recursive: true });
  const r = await run(["git", "clone", "--", url, dir], { cwd: dirname(dir) });
  if (!r.ok) throw new RepoError(`git clone failed:\n${r.out}`);
  return { path: dir, output: r.out, ms: r.ms };
}

// A first guess at the repo's test command, from the files it has. Onboarding shows it for you to confirm.
export function guessTestCommand(root: string): string | null {
  const has = (f: string) => existsSync(join(root, f));
  const read = (f: string) => (has(f) ? readFileSync(join(root, f), "utf8") : "");
  if (/^test\b[^:\n]*:/m.test(read("justfile") || read("Justfile") || read(".justfile"))) return "just test";
  if (has("package.json")) {
    try {
      const scripts = (JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts ?? {};
      const pm = has("bun.lock") || has("bun.lockb") ? "bun run" : has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm";
      if (scripts.test) return pm === "npm" ? "npm test" : `${pm} test`;
      if (pm === "bun run") return "bun test";
    } catch {}
  }
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.cfg")) return has("uv.lock") ? "uv run pytest" : "pytest";
  if (/^test:/m.test(read("Makefile"))) return "make test";
  if (has("Cargo.toml")) return "cargo test";
  if (has("go.mod")) return "go test ./...";
  return null;
}
