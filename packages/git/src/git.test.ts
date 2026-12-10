import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneName, git, guessTestCommand, inspectRepo, looksLikeGitUrl, tryWorktree } from "./index.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

// A repo with one commit on `main`.
async function repo(files: Record<string, string> = { "README.md": "hi\n" }): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-git-")));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "add", "-A");
  await git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  return dir;
}

describe("inspectRepo", () => {
  test("finds the root, base branch and test command from a subfolder", async () => {
    const dir = await repo({ "README.md": "x", "src/a.ts": "", "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "bun.lock": "" });
    const info = await inspectRepo(join(dir, "src"));
    expect(info).toMatchObject({ root: dir, baseBranch: "main", branch: "main", remoteUrl: null, testCommand: "bun run test" });
  });

  test("refuses a folder that isn't a repo", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-plain-")));
    dirs.push(dir);
    expect(inspectRepo(dir)).rejects.toThrow(/isn't a git repo/);
  });
});

test("guessTestCommand prefers a just recipe, then the package manager, then other tools", async () => {
  expect(guessTestCommand(await repo({ justfile: "test:\n    bun test\n", "package.json": "{}" }))).toBe("just test");
  expect(guessTestCommand(await repo({ "package.json": JSON.stringify({ scripts: { test: "jest" } }) }))).toBe("npm test");
  expect(guessTestCommand(await repo({ "pyproject.toml": "", "uv.lock": "" }))).toBe("uv run pytest");
  expect(guessTestCommand(await repo({ "go.mod": "" }))).toBe("go test ./...");
  expect(guessTestCommand(await repo())).toBeNull();
});

test("clone URLs", () => {
  expect(cloneName("git@github.com:acme/atlas.git")).toBe("atlas");
  expect(cloneName("https://github.com/acme/atlas")).toBe("atlas");
  expect(looksLikeGitUrl("git@github.com:acme/atlas.git")).toBe(true);
  expect(looksLikeGitUrl("https://github.com/acme/atlas")).toBe(true);
  expect(looksLikeGitUrl("~/dev/atlas")).toBe(false);
});

describe("tryWorktree", () => {
  test("creates a worktree, copies the files, runs setup, then removes it all", async () => {
    const dir = await repo({ "README.md": "x", ".gitignore": ".env\n" });
    writeFileSync(join(dir, ".env"), "SECRET_NAME=value\n");
    const r = await tryWorktree(dir, { dir: "", copy: [".env", ".env.*"], setup: "test -f .env && echo ready", teardown: "" });
    expect(r.ok).toBe(true);
    expect(r.steps.map((s) => s.name)).toEqual(["git worktree add", "copy files", "setup", "git worktree remove", "delete branch"]);
    expect(r.steps.find((s) => s.name === "copy files")!.output).toBe(".env");
    expect(r.steps.find((s) => s.name === "setup")!.output).toBe("ready");
    expect((await git(dir, "worktree", "list")).out.split("\n")).toHaveLength(1);
    expect((await git(dir, "branch", "--list", "factory/*")).out).toBe("");
    expect(readFileSync(join(dir, ".git", "info", "exclude"), "utf8")).toContain("/.worktrees/");
  });

  test("reports a failing setup and still cleans up", async () => {
    const dir = await repo();
    const r = await tryWorktree(dir, { dir: "", copy: [], setup: "echo nope; exit 3", teardown: "" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("exit 3");
    expect(existsSync(join(dir, ".worktrees")) && (await git(dir, "worktree", "list")).out.split("\n").length).toBe(1);
  });
});
