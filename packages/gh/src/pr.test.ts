import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "@factory/git";
import { comparePage, createPr, findLocal, openPr, pushBranch, replaceImages, repoOfRemote } from "./index.ts";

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

test("repoOfRemote reads owner and repo from https and ssh URLs, with the host when it isn't github.com", () => {
  expect(repoOfRemote("https://github.com/ops-kenshi/Meridian")).toBe("ops-kenshi/Meridian");
  expect(repoOfRemote("https://github.com/ops-kenshi/Meridian.git\n")).toBe("ops-kenshi/Meridian");
  expect(repoOfRemote("git@github.com:ops-kenshi/Meridian.git")).toBe("ops-kenshi/Meridian");
  expect(repoOfRemote("ssh://git@github.com:22/o/r.git")).toBe("o/r");
  expect(repoOfRemote("https://ghe.example.com/o/r/")).toBe("ghe.example.com/o/r");
  expect(repoOfRemote("/tmp/origin.git")).toBeNull();
  expect(repoOfRemote("https://github.com/o")).toBeNull();
});

test("gh is told the repo of origin, the remote the branch is pushed to, even beside an upstream", async () => {
  const cwd = tmp();
  await git(cwd, "init", "-q", "-b", "main");
  await git(cwd, "remote", "add", "upstream", "https://github.com/org/r");
  await git(cwd, "remote", "add", "origin", "git@github.com:me/r.git");
  // A gh that writes its arguments to a file, then prints a PR URL.
  const args = join(tmp(), "args");
  const gh = join(tmp(), "gh");
  writeFileSync(gh, `#!/bin/sh\necho "$*" > '${args}'\necho "OPEN https://github.com/me/r/pull/1"\n`);
  chmodSync(gh, 0o755);
  await openPr(gh, cwd, "b");
  expect(readFileSync(args, "utf8")).toEndWith(" --repo me/r\n");
  await createPr(gh, cwd, { base: "main", head: "b", title: "t", body: "x", draft: false });
  expect(readFileSync(args, "utf8")).toEndWith(" --repo me/r\n");
});

test("findLocal finds the images on this machine a PR body points at, not URLs, examples or comments", () => {
  const root = mkdtempSync(join(tmpdir(), "gh-img-"));
  dirs.push(root);
  for (const f of ["a.png", "my shots c.png", "d.png", "rel.png"]) writeFileSync(join(root, f), "png");
  const body = [
    `![a](${root}/a.png "title")`,
    `![c](<${root}/my shots c.png>)`,
    `<img width="300" src="${root}/d.png" alt="dee">`,
    "![rel](rel.png)",
    "![gone](/nowhere/x.png)",
    "![e](https://x.y/e.png)",
    "```md\n![example](/ex.png)\n```",
    "<!-- ![hint](/hint.png) -->",
  ].join("\n");
  const { images, missing } = findLocal(body, root);
  expect(images.map((i) => i.path)).toEqual([`${root}/a.png`, `${root}/my shots c.png`, `${root}/d.png`, `${root}/rel.png`, "/nowhere/x.png"]);
  expect(missing).toEqual(["/nowhere/x.png"]);
  const urls = Object.fromEntries(images.map((i, n) => [i.path, `https://github.com/user-attachments/assets/${n}`]));
  const out = replaceImages(body, images, urls);
  expect(out).toContain('<img alt="a" src="https://github.com/user-attachments/assets/0">');
  expect(out).toContain('<img width="300" src="https://github.com/user-attachments/assets/2" alt="dee">');
  expect(out).toContain("![e](https://x.y/e.png)");
  expect(out).toContain("![example](/ex.png)");
});

test("comparePage is where a PR for the branch would be opened", () => {
  expect(comparePage("o/r", "main", "factory/wo-1-pin")).toBe("https://github.com/o/r/compare/main...factory/wo-1-pin?expand=1");
  expect(comparePage("ghe.example.com/o/r", "dev", "x")).toBe("https://ghe.example.com/o/r/compare/dev...x?expand=1");
});
