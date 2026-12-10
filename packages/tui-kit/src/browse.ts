// What the folder browser (Modals.browse) shows: a folder's entries, whether one is a git repo and on which branch,
// and paths shortened for a narrow column. Reads the local filesystem only.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type DirEntry = { name: string; dir: boolean; repo: boolean };

// A folder's entries: folders first, then files, each by name; dot-entries only with `hidden`.
export function listDir(path: string, o: { hidden?: boolean; dirsOnly?: boolean } = {}): { entries: DirEntry[]; error: string | null } {
  let names: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
  try {
    names = readdirSync(path, { withFileTypes: true });
  } catch (err) {
    return { entries: [], error: (err as NodeJS.ErrnoException).code === "EACCES" ? "can't read this folder (permission)" : "can't read this folder" };
  }
  const entries: DirEntry[] = [];
  for (const d of names) {
    if (!o.hidden && d.name.startsWith(".")) continue;
    let dir = d.isDirectory();
    if (d.isSymbolicLink()) {
      try {
        dir = statSync(join(path, d.name)).isDirectory();
      } catch {
        dir = false;
      }
    }
    if (o.dirsOnly && !dir) continue;
    entries.push({ name: d.name, dir, repo: dir && existsSync(join(path, d.name, ".git")) });
  }
  const byName = (a: DirEntry, b: DirEntry) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  entries.sort((a, b) => (a.dir === b.dir ? byName(a, b) : a.dir ? -1 : 1));
  return { entries, error: null };
}

// The branch a repo has checked out, read from .git/HEAD (or the worktree's own HEAD). Null when unknown.
export function repoBranch(path: string): string | null {
  try {
    let git = join(path, ".git");
    if (statSync(git).isFile()) {
      const to = readFileSync(git, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
      if (!to) return null;
      git = resolve(path, to);
    }
    const head = readFileSync(join(git, "HEAD"), "utf8").trim();
    return head.startsWith("ref: refs/heads/") ? head.slice(16) : head.slice(0, 8);
  } catch {
    return null;
  }
}

export const parentOf = (path: string) => dirname(path);

// ~ for the home folder.
export function tildify(path: string, home = homedir()): string {
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

// The end of a path that fits `n` columns, with … in front when cut.
export function cutLeft(text: string, n: number): string {
  if (Bun.stringWidth(text) <= n) return text;
  let out = "";
  for (const ch of [...text].reverse()) {
    if (Bun.stringWidth(ch + out) > n - 1) break;
    out = ch + out;
  }
  return `…${out}`;
}
