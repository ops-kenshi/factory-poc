import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { committedSince, commitAll, diffStat, git, headSha, undoCommitsSince } from "./index.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

async function repo(): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-commit-")));
  dirs.push(dir);
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.name", "t");
  await git(dir, "config", "user.email", "t@example.com");
  writeFileSync(join(dir, "README.md"), "hi\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "init");
  return dir;
}

test("undoCommitsSince moves HEAD back and keeps the changes", async () => {
  const dir = await repo();
  const start = await headSha(dir);
  expect(await undoCommitsSince(dir, start)).toBe(false);
  writeFileSync(join(dir, "a.txt"), "a\n");
  await git(dir, "add", "a.txt");
  await git(dir, "commit", "-q", "-m", "someone else's commit");
  expect(await undoCommitsSince(dir, start)).toBe(true);
  expect(await headSha(dir)).toBe(start);
  expect((await git(dir, "status", "--porcelain")).out).toBe("A  a.txt");
});

test("commitAll commits everything but the excluded files, and nothing when there's nothing", async () => {
  const dir = await repo();
  expect(await commitAll(dir, "empty")).toBeNull();
  writeFileSync(join(dir, "a.txt"), "a\n");
  writeFileSync(join(dir, ".env"), "NAME=value\n");
  const sha = await commitAll(dir, ":sparkles: Add a", [".env"]);
  expect(sha).toBe(await headSha(dir));
  expect((await git(dir, "log", "-1", "--format=%s")).out).toBe(":sparkles: Add a");
  expect((await git(dir, "ls-tree", "-r", "--name-only", "HEAD")).out.split("\n")).toEqual(["README.md", "a.txt"]);
  expect((await git(dir, "status", "--porcelain")).out).toBe("?? .env");
  // Only the excluded file is left: nothing to commit.
  expect(await commitAll(dir, "again", [".env"])).toBeNull();
});

test("committedSince and diffStat compare with where the branch left the base", async () => {
  const dir = await repo();
  await git(dir, "switch", "-q", "-c", "work");
  expect(await committedSince(dir, "main")).toBe(false);
  writeFileSync(join(dir, "b.txt"), "b\n");
  // Not committed yet, as a file copied into a worktree never is.
  expect(await committedSince(dir, "main")).toBe(false);
  await commitAll(dir, "b");
  expect(await committedSince(dir, "main")).toBe(true);
  expect(await diffStat(dir, "main")).toContain("b.txt");
});
