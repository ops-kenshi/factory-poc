import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPr, git, openPr, pushBranch } from "./index.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function tmp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-gh-")));
  dirs.push(dir);
  return dir;
}

// A stand-in gh that prints `out` and exits with `code`.
function fakeGh(out: string, code = 0) {
  const path = join(tmp(), "gh");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${out}'\nexit ${code}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("openPr reuses only an open PR", async () => {
  const cwd = tmp();
  expect(await openPr(fakeGh("OPEN https://github.com/o/r/pull/3"), cwd, "b")).toBe("https://github.com/o/r/pull/3");
  expect(await openPr(fakeGh("MERGED https://github.com/o/r/pull/3"), cwd, "b")).toBeNull();
  expect(await openPr(fakeGh("no pull requests found", 1), cwd, "b")).toBeNull();
});

test("createPr returns the new PR's URL, and fails without one", async () => {
  const cwd = tmp();
  const o = { base: "main", head: "b", title: "t", body: "x", draft: true };
  expect(await createPr(fakeGh("https://github.com/o/r/pull/9"), cwd, o)).toBe("https://github.com/o/r/pull/9");
  expect(createPr(fakeGh("a pull request already exists", 1), cwd, o)).rejects.toThrow(/gh pr create failed/);
});

test("pushBranch fails with git's message when there's no origin", async () => {
  const dir = tmp();
  await git(dir, "init", "-q", "-b", "main");
  expect(pushBranch(dir, "main")).rejects.toThrow(/git push failed/);
});
