import { afterEach, expect, test } from "bun:test";
import { BoxRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cutLeft, listDir, repoBranch, tildify } from "./browse.ts";
import { Modals } from "./modals.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

// root/ with dev/{api (a repo on trunk), web, .cache}, a file, and notes/
function tree(): string {
  // In a folder of its own: a test lists the parent too, and the temp folder can be full of others.
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "factory-")));
  dirs.push(parent);
  const root = join(parent, "factory-browse-x");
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

test("the browser: the folder you're in on top, l opens a folder, enter picks, h on top moves up, t types", async () => {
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
  const frame = async () => {
    await Bun.sleep(20);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const browse = (o: { allowType?: boolean } = {}) => m.browse("Pick", { start: root, home: "/nowhere", ...o });
  t.renderer.keyInput.on("keypress", (k) => m.key(k));

  // The cursor starts on dev/ (the first folder); l opens it, l again steps onto api/, j to web/; enter picks it.
  let r = browse();
  const first = await frame();
  expect(first).toMatch(/▼ .*factory-browse-/);
  expect(first).toMatch(/▶ .{0,2}dev/);
  await press("l");
  const open = await frame();
  expect(open).toMatch(/▼ .{0,2}dev/);
  expect(open).toMatch(/api +git · trunk/);
  expect(open).toContain("README.md");
  await press("l", "j", "enter");
  expect(await r).toEqual({ kind: "path", path: join(root, "dev/web") });

  // k from dev/ reaches the top row, which picks the folder you're in.
  r = browse();
  await press("k", "enter");
  expect(await r).toEqual({ kind: "path", path: root });

  // h on the top row moves up to its parent, with the folder you were in under it.
  r = browse();
  await press("k", "h");
  const up = await frame();
  expect(up).toMatch(new RegExp(`▼ .{0,2}${dirname(root)} `));
  expect(up).toMatch(/▼ .{0,2}factory-browse-/);
  // The cursor is on the folder you came from; gg reaches the new top row.
  await press("g", "g", "enter");
  expect(await r).toEqual({ kind: "path", path: dirname(root) });

  // / filters (the rows it sits in stay); t (when allowed) hands back the folder under the cursor.
  r = browse({ allowType: true });
  await press("l", "/", "w", "e", "enter");
  expect(await r).toEqual({ kind: "path", path: join(root, "dev/web") });
  r = browse({ allowType: true });
  await press("t");
  expect(await r).toEqual({ kind: "type", dir: join(root, "dev") });
  t.renderer.destroy();
});

test("the tree loads levels asynchronously, enter opens what can't be picked, and puts tags at the right edge", async () => {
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
  const frame = async () => {
    await Bun.sleep(30);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const r = m.tree("Pick", source, { pick: (path, item) => `${path.map((p) => p.id).join("/")}/${item.id}` });
  expect(await frame()).toMatch(/▶ Engineering/);
  // enter on a space opens it (loading… until its folders come); j then enter picks the folder.
  t.mockInput.pressEnter();
  await Bun.sleep(1);
  await t.renderOnce();
  expect(t.captureCharFrame()).toContain("loading…");
  const f = await frame();
  expect(f).toMatch(/▼ Engineering/);
  expect(f).toMatch(/ {4}Sprint {20,}2 lists │/);
  expect(f).toContain("Engineering ─");
  expect(f).toContain("1 of 3");
  t.mockInput.pressKey("j");
  t.mockInput.pressEnter();
  expect(await r).toBe("eng/f1");
  expect(asked.filter((a) => a === "eng")).toHaveLength(1);
  t.renderer.destroy();
});

test("a deep search finds what's in closed items, loading them; a plain one only what's shown", async () => {
  const t = await createTestRenderer({ width: 120, height: 24 });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  t.renderer.keyInput.on("keypress", (k) => m.key(k));
  // A space, its folder, the folder's lists: none of them open.
  const level = async (path: { id: string }[]) => {
    await Bun.sleep(5);
    if (path.length === 0) return { items: [{ id: "space", label: "Data Science", open: true }] };
    if (path.length === 1) return { items: [{ id: "folder", label: "Testing", open: true, pick: true }] };
    return { items: [{ id: "copy", label: "Meridian Copy", pick: true }, { id: "orig", label: "Meridian", pick: true }] };
  };
  const frame = async () => {
    await Bun.sleep(60);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const search = async (deepSearch: boolean) => {
    const r = m.tree("Pick", { children: level, where: () => "top", deepSearch }, { pick: (path, item) => `${path.map((p) => p.id).join("/")}/${item.id}` });
    await frame();
    t.mockInput.pressKey("/");
    await t.mockInput.typeText("copy");
    return { r, f: await frame() };
  };

  const deep = await search(true);
  expect(deep.f).toContain("Meridian Copy");
  // The rows it sits in stay, open.
  expect(deep.f).toMatch(/▼ Data Science/);
  expect(deep.f).toMatch(/▼ Testing/);
  expect(deep.f).toContain("3 shown");
  t.mockInput.pressEnter();
  expect(await deep.r).toBe("space/folder/copy");

  const plain = await search(false);
  expect(plain.f).not.toContain("Meridian Copy");
  expect(plain.f).toContain("0 shown");
  for (let i = 0; i < 3; i++) {
    t.mockInput.pressEscape();
    await frame();
  }
  expect(await plain.r).toBeNull();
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
  const frame = async () => {
    await Bun.sleep(20);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const open = () => m.tree("Pick", source, { pick: (_p, item) => item.id });

  // j and k are typed into the filter, not moves; ctrl+n/p move.
  let r = open();
  t.mockInput.pressKey("/");
  await t.mockInput.typeText("j");
  t.mockInput.pressKey("n", { ctrl: true });
  t.mockInput.pressKey("n", { ctrl: true });
  t.mockInput.pressKey("p", { ctrl: true });
  t.mockInput.pressEnter();
  expect(await r).toBe("jade");

  // esc: back to the list, the filter stays and j moves.
  r = open();
  t.mockInput.pressKey("/");
  await t.mockInput.typeText("j");
  t.mockInput.pressEscape();
  const f = await frame();
  expect(f).toContain("esc clear filter");
  expect(f).not.toContain("alpha");
  t.mockInput.pressKey("j");
  t.mockInput.pressEnter();
  expect(await r).toBe("jet");

  // esc again: the filter is cleared; once more: the tree closes.
  r = open();
  t.mockInput.pressKey("/");
  await t.mockInput.typeText("j");
  t.mockInput.pressEscape();
  await frame();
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

test("a panel's divider is joined to the rule above and the bottom border, its mark merged into both sides", async () => {
  const { Panel } = await import("./panel.ts");
  const { TextRenderable } = await import("@opentui/core");
  const t = await createTestRenderer({ width: 30, height: 8 });
  const p = new Panel(t.renderer, { name: "Work", key: "0", box: { width: 30, height: 8 } });
  p.add(new TextRenderable(t.renderer, { content: "head", height: 1 }));
  p.add(p.rule());
  const row = new BoxRenderable(t.renderer, { flexDirection: "row", flexGrow: 1 });
  const side = new BoxRenderable(t.renderer, { width: 10, paddingRight: 1 });
  side.add(new TextRenderable(t.renderer, { content: "one\ntwo" }));
  row.add(side);
  p.add(row);
  t.renderer.root.add(p.node);
  p.divider = { of: side, mark: 1 };
  await t.renderOnce();
  const lines = t.captureCharFrame().split("\n");
  expect(lines[2]).toBe(`├${"─".repeat(9)}┬${"─".repeat(18)}┤`);
  expect(lines[3]![10]).toBe("│");
  // The selected row: half blocks on the left border and the line.
  expect(lines[4]![0]).toBe("▐");
  expect(lines[4]![10]).toBe("▌");
  expect(lines[7]![10]).toBe("┴");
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
