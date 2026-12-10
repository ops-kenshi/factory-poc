import { afterEach, expect, test } from "bun:test";
import { BoxRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cutLeft, listDir, repoBranch, tildify } from "./browse.ts";
import { Modals } from "./modals.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

// root/ with dev/{api (a repo on trunk), web, .cache}, a file, and notes/
function tree(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-browse-")));
  dirs.push(root);
  for (const d of ["dev/api/.git", "dev/web/src", "dev/.cache", "notes"]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "dev/api/.git/HEAD"), "ref: refs/heads/trunk\n");
  writeFileSync(join(root, "dev/README.md"), "x");
  writeFileSync(join(root, "dev/Zeta"), "x");
  return root;
}

test("listDir puts folders first, marks repos, and hides dot entries unless asked", () => {
  const root = tree();
  const names = (o = {}) => listDir(join(root, "dev"), o).entries.map((e) => `${e.name}${e.dir ? "/" : ""}${e.repo ? " git" : ""}`);
  expect(names()).toEqual(["api/ git", "web/", "README.md", "Zeta"]);
  expect(names({ hidden: true, dirsOnly: true })).toEqual([".cache/", "api/ git", "web/"]);
  expect(listDir(join(root, "nope")).error).toBe("can't read this folder");
});

test("repoBranch reads HEAD, also through a worktree's .git file", () => {
  const root = tree();
  expect(repoBranch(join(root, "dev/api"))).toBe("trunk");
  mkdirSync(join(root, "wt"));
  writeFileSync(join(root, "wt/.git"), `gitdir: ${join(root, "dev/api/.git")}\n`);
  expect(repoBranch(join(root, "wt"))).toBe("trunk");
  expect(repoBranch(join(root, "notes"))).toBeNull();
});

test("tildify and cutLeft shorten paths", () => {
  expect(tildify("/Users/a/dev/x", "/Users/a")).toBe("~/dev/x");
  expect(tildify("/Users/a", "/Users/a")).toBe("~");
  expect(tildify("/Users/ab/x", "/Users/a")).toBe("/Users/ab/x");
  expect(cutLeft("/very/long/path/here", 10)).toBe("…path/here");
  expect(cutLeft("/short", 10)).toBe("/short");
});

test("the browser: l goes in, h comes back to where you were, enter picks, ./ is the folder you're in", async () => {
  const root = tree();
  const t = await createTestRenderer({ width: 120, height: 30 });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      if (k === "enter") t.mockInput.pressEnter();
      else if (k === "esc") t.mockInput.pressEscape();
      else t.mockInput.pressKey(k);
      await Bun.sleep(5);
    }
  };
  const browse = (o: { allowType?: boolean } = {}) => m.browse("Pick", { start: root, ...o });
  const key = (k: Parameters<typeof m.key>[0]) => m.key(k);
  t.renderer.keyInput.on("keypress", key);

  // dev/ is first: l goes in; the cursor starts on api/, j moves to web/; enter picks it.
  let r = browse();
  await press("l", "j", "enter");
  expect(await r).toEqual({ kind: "path", path: join(root, "dev/web") });

  // h from dev/ comes back with the cursor on dev/; k reaches ./, which picks the folder you're in.
  r = browse();
  await press("l", "h", "k", "enter");
  expect(await r).toEqual({ kind: "path", path: root });

  // The title row shows where you are.
  r = browse();
  await press("l");
  await t.renderOnce();
  expect(t.captureCharFrame()).toContain(join(root, "dev"));
  await press("esc");
  expect(await r).toBeNull();

  // / filters; t (when allowed) hands back the folder you're in, to type a path from.
  r = browse({ allowType: true });
  await press("l", "/", "w", "e", "enter");
  expect(await r).toEqual({ kind: "path", path: join(root, "dev/web") });
  r = browse({ allowType: true });
  await press("l", "t");
  expect(await r).toEqual({ kind: "type", dir: join(root, "dev") });
  t.renderer.destroy();
});
