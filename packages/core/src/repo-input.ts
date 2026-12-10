// What someone types where a repo is asked for: a path (".", "~/dev/x", relative) or a git URL to clone.
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export const looksLikeGitUrl = (s: string) => /^(https?:\/\/|ssh:\/\/|git@|[\w.-]+@[\w.-]+:)/.test(s.trim());

// An absolute path for `input`, with ~ expanded and relative paths taken from `cwd`.
export function expandPath(input: string, cwd: string, home = homedir()): string {
  const s = input.trim();
  if (s === "~") return home;
  if (s.startsWith("~/")) return resolve(home, s.slice(2));
  return isAbsolute(s) ? resolve(s) : resolve(cwd, s || ".");
}
