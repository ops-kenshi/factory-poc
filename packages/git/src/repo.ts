// Looking at a repo for onboarding: is it one, where is its root, its remote, its base branch, and a guess at its
// test command. And cloning one from a URL.
import type { ClonePlan } from "@factory/core";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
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
// Folders factory never clears: `/`, and any folder that is or holds a protected path (the home folder, factory's
// own checkout and state, a project's repo).
function guardClear(dir: string, protect: string[]): void {
  if (dir === "/") throw new RepoError("factory won't clear /. Choose an empty folder, or type a new one.");
  for (const p of protect.map((x) => resolve(x))) {
    if (p === dir || p.startsWith(`${dir}/`)) {
      throw new RepoError(`factory won't clear ${dir}: ${p === dir ? "it's" : `it holds ${p}`}. Choose an empty folder, or type a new one.`);
    }
  }
}

// Where cloning into `folder` puts the repo: always that folder (see ClonePlan). Throws for a file, or for a folder
// with things in it that factory won't clear.
export function clonePlan(folder: string, o: { protect?: string[]; holdIn: string }): ClonePlan {
  const dir = resolve(folder);
  const exists = existsSync(dir);
  if (exists && !statSync(dir).isDirectory()) throw new RepoError(`${dir} is a file, not a folder`);
  const names = exists ? readdirSync(dir).sort((a, b) => a.localeCompare(b)) : [];
  if (!names.length) return { path: dir, into: "folder", folderExists: exists };
  guardClear(dir, o.protect ?? []);
  return { path: dir, into: "clear", folderExists: true, contents: { count: names.length, names: names.slice(0, 8), holdIn: o.holdIn } };
}

// Moves a file or folder, copying when it's on another volume.
function move(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

// Clones `url` into exactly `path`, making its parent folders if needed. A folder with things in it is refused,
// unless `clear`: then they're moved into a new folder under `holdIn` first (and moved back if the clone fails).
export async function cloneRepo(
  url: string,
  path: string,
  o: { clear?: boolean; holdIn?: string; protect?: string[] } = {},
): Promise<{ path: string; output: string; ms: number; held: string | null }> {
  const dir = resolve(path);
  if (existsSync(dir) && !statSync(dir).isDirectory()) throw new RepoError(`${dir} is a file, not a folder`);
  const names = existsSync(dir) ? readdirSync(dir) : [];
  let held: string | null = null;
  if (names.length) {
    if (!o.clear || !o.holdIn) throw new RepoError(`${dir} isn't empty`);
    guardClear(dir, o.protect ?? []);
    held = join(o.holdIn, `${new Date().toISOString().replace(/[:.]/g, "-")}-${basename(dir)}`);
    mkdirSync(held, { recursive: true, mode: 0o700 });
    for (const n of names) move(join(dir, n), join(held, n));
  }
  mkdirSync(dirname(dir), { recursive: true });
  const r = await run(["git", "clone", "--", url, dir], { cwd: dirname(dir) });
  if (!r.ok) {
    if (held) {
      for (const n of existsSync(dir) ? readdirSync(dir) : []) rmSync(join(dir, n), { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      for (const n of readdirSync(held)) move(join(held, n), join(dir, n));
      rmSync(held, { recursive: true, force: true });
    }
    throw new RepoError(`git clone failed${held ? " (the folder's things are back in place)" : ""}:\n${r.out}`);
  }
  return { path: dir, output: r.out, ms: r.ms, held };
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
