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

test("the tree loads levels asynchronously, goes into what can't be picked, and puts tags at the right edge", async () => {
  const t = await createTestRenderer({ width: 120, height: 24 });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  t.renderer.keyInput.on("keypress", (k) => m.key(k));
  const asked: string[] = [];
  const source = {
    children: async (path: { id: string }[]) => {
      asked.push(path.map((p) => p.id).join("/") || "top");
      await Bun.sleep(10);
      return path.length === 0
        ? { items: [{ id: "eng", label: "Engineering", open: true }, { id: "ops", label: "Ops", open: true }] }
        : { items: [{ id: "f1", label: "Sprint", tag: "2 lists", pick: true }] };
    },
    where: (path: { label: string }[]) => path.map((p) => p.label).join(" › ") || "top",
  };
  const r = m.tree("Pick", source, { pick: (path, item) => `${path.map((p) => p.id).join("/")}/${item.id}` });
  await Bun.sleep(30);
  // enter on a space goes in; enter on the folder picks it.
  t.mockInput.pressEnter();
  await Bun.sleep(30);
  await t.renderOnce();
  const row = t.captureCharFrame().split("\n").find((l) => l.includes("Sprint"))!;
  expect(row).toMatch(/▶ Sprint {10,}2 lists │/);
  expect(t.captureCharFrame()).toContain("Engineering ─");
  t.mockInput.pressEnter();
  expect(await r).toBe("eng/f1");
  // Each level was asked for once (the preview of Engineering loaded it before going in).
  expect(asked.filter((a) => a === "eng")).toHaveLength(1);
  t.renderer.destroy();
});

test("in the tree's filter ctrl+n/p move; esc goes back to the list, then clears the filter, then goes back", async () => {
  const t = await createTestRenderer({ width: 120, height: 24 });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  t.renderer.keyInput.on("keypress", (k) => m.key(k));
  const names = ["alpha", "beta", "jade", "jet", "kilo"];
  const source = { children: () => ({ items: names.map((n) => ({ id: n, label: n, pick: true })) }), where: () => "top" };
  const r = m.tree("Pick", source, { pick: (_p, item) => item.id });
  const frame = async () => {
    await Bun.sleep(20);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const cursorOn = async () => (await frame()).match(/▶ (\w+)/)?.[1];

  // j and k are typed into the filter, not moves.
  t.mockInput.pressKey("/");
  await t.mockInput.typeText("j");
  expect(await cursorOn()).toBe("jade");
  t.mockInput.pressKey("n", { ctrl: true });
  expect(await cursorOn()).toBe("jet");
  t.mockInput.pressKey("p", { ctrl: true });
  expect(await cursorOn()).toBe("jade");

  // esc: back to the list, the filter stays and j moves.
  t.mockInput.pressEscape();
  expect(await frame()).toContain("esc clear filter");
  t.mockInput.pressKey("j");
  expect(await cursorOn()).toBe("jet");
  expect(await frame()).not.toContain("alpha");

  // esc again: the filter is cleared; once more: the browser closes.
  t.mockInput.pressEscape();
  expect(await frame()).toContain("alpha");
  expect(await frame()).toContain("esc back");
  t.mockInput.pressEscape();
  expect(await r).toBeNull();
  t.renderer.destroy();
});

test("pickMany toggles rows with space, starts from what's chosen, and esc keeps nothing", async () => {
  const t = await createTestRenderer({ width: 100, height: 24 });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  t.renderer.keyInput.on("keypress", (k) => m.key(k));
  const items = ["to do", "backlog", "review"].map((s) => ({ label: s, value: s }));
  const frame = async () => {
    await Bun.sleep(20);
    await t.renderOnce();
    return t.captureCharFrame();
  };

  const r = m.pickMany("Triage", items, { chosen: ["review"] });
  expect(await frame()).toContain("1 chosen");
  t.mockInput.pressKey(" ");
  t.mockInput.pressKey("j");
  t.mockInput.pressKey("j");
  t.mockInput.pressKey(" ");
  const f = await frame();
  expect(f).toMatch(/✓ to do/);
  expect(f).toMatch(/· review/);
  t.mockInput.pressEnter();
  expect(await r).toEqual(["to do"]);

  const again = m.pickMany("Triage", items, { chosen: ["review"] });
  t.mockInput.pressKey(" ");
  t.mockInput.pressEscape();
  expect(await again).toBeNull();
  t.renderer.destroy();
});

test("pick's detail box follows the cursor under the list; with filter off, / does nothing", async () => {
  const t = await createTestRenderer({ width: 100, height: 30 });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  t.renderer.keyInput.on("keypress", (k) => m.key(k));
  const frame = async () => {
    await Bun.sleep(20);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const items = [
    { label: "Folder", value: "f" },
    { label: "Statuses", value: "s" },
  ];
  // The second row's detail is taller: the list mustn't move for it.
  const r = m.pick("Settings", items, {
    filter: false,
    detail: (i) => ({ title: `${i.label} box`, rows: [[{ text: `about ${i.value}` }], ...(i.value === "s" ? [[], [], [], [], []] : [])] }),
  });
  let f = await frame();
  const lines = f.split("\n");
  const list = lines.findIndex((l) => l.includes("Settings"));
  const box = lines.findIndex((l) => l.includes("Folder box"));
  expect(box).toBeGreaterThan(list);
  expect(f).toContain("about f");
  expect(f).not.toContain("/ filter");
  t.mockInput.pressKey("/");
  t.mockInput.pressKey("j");
  f = await frame();
  expect(f.split("\n").findIndex((l) => l.includes("Settings"))).toBe(list);
  expect(f).toContain("Statuses box");
  expect(f).toContain("about s");
  t.mockInput.pressEnter();
  expect(await r).toBe("s");
  // Closed with the list: no box left on the screen.
  expect(await frame()).not.toContain("Statuses box");
  t.renderer.destroy();
});

test("a panel draws textRules rows as separators joined to its border", async () => {
  const { Panel } = await import("./panel.ts");
  const { TextRenderable } = await import("@opentui/core");
  const t = await createTestRenderer({ width: 30, height: 8 });
  const p = new Panel(t.renderer, { name: "Card", key: "0", box: { width: 30, height: 8 } });
  const text = new TextRenderable(t.renderer, { content: "one\n\ntwo", paddingX: 1 });
  p.add(text);
  t.renderer.root.add(p.node);
  p.textRules = { of: text, rows: [1] };
  await t.renderOnce();
  const lines = t.captureCharFrame().split("\n");
  expect(lines[2]).toBe(`├${"─".repeat(28)}┤`);
  expect(lines[1]).toContain("one");
  t.renderer.destroy();
});

test("docked keeps the last popup in place and opens the flow's popups in the box under it", async () => {
  const t = await createTestRenderer({ width: 90, height: 30 });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  t.renderer.keyInput.on("keypress", (k) => m.key(k));
  const frame = async () => {
    await Bun.sleep(20);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const sections = [
    { label: "Models", value: "m" },
    { label: "Commands", value: "c" },
  ];
  const picked = m.pick("Settings", sections, { filter: false, detail: (r) => ({ title: r.label, rows: [[{ text: "preview" }]] }) });
  t.mockInput.pressKey("j");
  t.mockInput.pressEnter();
  expect(await picked).toBe("c");

  const typed = m.docked(() => m.text("Test command", { initial: "bun test" }));
  const f = await frame();
  const lines = f.split("\n");
  const settings = lines.findIndex((l) => l.includes("Settings"));
  const field = lines.findIndex((l) => l.includes("Test command"));
  expect(settings).toBeGreaterThanOrEqual(0);
  expect(field).toBeGreaterThan(settings);
  expect(f).toMatch(/▶ Commands/);
  expect(f).toContain("› bun test");
  t.mockInput.pressEnter();
  expect(await typed).toBe("bun test");
  expect(m.open).toBe(false);
  expect(await frame()).not.toContain("Settings");
  t.renderer.destroy();
});

test("pick moves with G, gg, ctrl-d and ctrl-u", async () => {
  const t = await createTestRenderer({ width: 90, height: 30 });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  t.renderer.keyInput.on("keypress", (k) => m.key(k));
  const items = Array.from({ length: 9 }, (_, i) => ({ label: `row ${i}`, value: i }));
  const after = async (press: () => void) => {
    const r = m.pick("Rows", items);
    press();
    t.mockInput.pressEnter();
    return r;
  };
  expect(await after(() => t.mockInput.pressKey("G", { shift: true }))).toBe(8);
  expect(await after(() => (t.mockInput.pressKey("G", { shift: true }), t.mockInput.pressKey("g"), t.mockInput.pressKey("g")))).toBe(0);
  expect(await after(() => t.mockInput.pressKey("d", { ctrl: true }))).toBe(5);
  expect(await after(() => (t.mockInput.pressKey("d", { ctrl: true }), t.mockInput.pressKey("d", { ctrl: true })))).toBe(8);
  expect(await after(() => (t.mockInput.pressKey("G", { shift: true }), t.mockInput.pressKey("u", { ctrl: true })))).toBe(3);
  // One g alone doesn't move.
  expect(await after(() => (t.mockInput.pressKey("j"), t.mockInput.pressKey("g")))).toBe(1);
  t.renderer.destroy();
});
