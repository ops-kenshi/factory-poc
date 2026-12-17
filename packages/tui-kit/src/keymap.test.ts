import { afterEach, expect, test } from "bun:test";
import { KeyEvent } from "@opentui/core";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Action, type ActionId, ACTIONS } from "./actions.ts";
import { CHORD_MS, keymap, Keys, readKey, showKey, strokeOf, unusable } from "./keymap.ts";

afterEach(() => keymap.resetAll());

const ev = (name: string, o: { ctrl?: boolean; shift?: boolean; meta?: boolean; sequence?: string } = {}) =>
  new KeyEvent({ name, ctrl: false, meta: false, shift: false, option: false, sequence: name, number: false, raw: "", eventType: "press", source: "raw", ...o });

test("a press is written the same however it's sent", () => {
  expect(strokeOf(ev("g"))).toBe("g");
  expect(strokeOf(ev("g", { shift: true, sequence: "G" }))).toBe("G");
  expect(strokeOf(ev("g", { shift: true, sequence: "\x1b[103;2u" }))).toBe("G");
  expect(strokeOf(ev(",", { shift: true, sequence: "<" }))).toBe("<");
  expect(strokeOf(ev("p", { ctrl: true, sequence: "\x10" }))).toBe("ctrl+p");
  expect(strokeOf(ev("n", { ctrl: true, shift: true, sequence: "\x1b[27;6;78~" }))).toBe("ctrl+shift+n");
  expect(strokeOf(ev("space", { sequence: " " }))).toBe("space");
  expect(strokeOf(ev("return", { sequence: "\r" }))).toBe("enter");
});

test("saved keys are read as they're pressed, or not at all", () => {
  expect(readKey("shift+ctrl+N")).toBe("ctrl+shift+n");
  expect(readKey("g  g")).toBe("g g");
  expect(readKey("+")).toBe("+");
  expect(readKey("ctrl++")).toBe("ctrl++");
  for (const bad of ["", " ", "a b c", "hello!", 3, null]) expect(readKey(bad)).toBe(null);
  expect(showKey("g g")).toBe("gg");
  expect(showKey("ctrl+k s")).toBe("ctrl+k s");
});

test("no two actions start with the same key where both work, and each is used", () => {
  for (const a of ACTIONS as readonly Action[]) {
    for (const k of a.keys) {
      expect([a.id, k, ...keymap.taken(a.id as ActionId, k).map((b) => b.id)]).toEqual([a.id, k]);
      expect([a.id, readKey(k), unusable(a.id as ActionId, k)]).toEqual([a.id, k, null]);
    }
  }
  const code = [import.meta.dir, join(import.meta.dir, "../../tui/src")]
    .flatMap((d) => readdirSync(d).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "actions.ts").map((f) => readFileSync(join(d, f), "utf8")))
    .join("\n");
  expect(ACTIONS.filter((a) => !code.includes(`case "${a.id}"`) && !code.includes(`=== "${a.id}"`) && !code.includes(`key: "${a.id}"`)).map((a) => a.id)).toEqual([]);
});

test("a key that also starts another waits for it: g g is the top, g alone goes", async () => {
  const late: string[] = [];
  const keys = new Keys((id) => late.push(id));
  expect(keys.press("factory", ev("g"))).toBe("waiting");
  expect(keys.press("factory", ev("g"))).toBe("move.top");
  await Bun.sleep(CHORD_MS + 50);
  expect(late).toEqual([]);

  expect(keys.press("factory", ev("g"))).toBe("waiting");
  await Bun.sleep(CHORD_MS + 50);
  expect(late).toEqual(["factory.go"]);
  // Another key drops the first. Where g is nothing by itself, nothing comes of it.
  expect(keys.press("factory", ev("g"))).toBe("waiting");
  expect(keys.press("factory", ev("j"))).toBe("move.down");
  expect(keys.press("snapshots", ev("g"))).toBe("waiting");
  await Bun.sleep(CHORD_MS + 50);
  expect(late).toEqual(["factory.go"]);
});

test("changed keys work at once, with the fixed ones; the same key can do two things in two places", () => {
  const keys = new Keys(() => {});
  expect(keymap.taken("factory.sync", "r").map((a) => a.id)).toEqual(["factory.retry"]);
  expect(keymap.give("move.down", "j", "n")).toBe(null);
  expect(keys.press("factory", ev("n"))).toBe("move.down");
  expect(keys.press("factory", ev("j"))).toBe(null);
  expect(keys.press("factory", ev("down", { sequence: "\x1b[B" }))).toBe("move.down");
  expect(keymap.pair("move.down", "move.up")).toBe("n/k");
  expect(keymap.pair("typing.next", "typing.prev")).toBe("ctrl+n/p");
});

test("a swap gives the other action the old key, and changes nothing when that can't be", () => {
  expect(keymap.give("factory.sync", "s", "r")).toBe(null);
  expect(keymap.overrides()).toEqual({ "factory.sync": ["r"], "factory.retry": ["s"] });
  // Back to the default takes the swap back whole.
  expect(keymap.reset("factory.sync").map((a) => a.id)).toEqual(["factory.retry"]);
  expect(keymap.overrides()).toEqual({});

  // Down would get x on every screen and in popups, where x chooses.
  expect(keymap.give("factory.cancel", "x", "j")).toContain("“Down” would get x");
  // One more key, taken from an action that has no other.
  expect(keymap.give("factory.sync", null, "r")).toContain("no key left");
  expect(keymap.overrides()).toEqual({});
  expect(keymap.give("factory.sync", null, "l")).toBe(null);
  expect(keymap.overrides()).toEqual({ "factory.sync": ["s", "l"], "factory.detail": ["0"] });
});

test("the way to this screen and out can't lose its last key; typed letters and fixed keys can't be keys", () => {
  expect(keymap.remove("app.quit", "q")).toContain("needs a key");
  expect(keymap.remove("factory.sync", "s")).toBe(null);
  expect(keymap.hint("factory.sync")).toBe("");
  expect(unusable("typing.next", "n")).not.toBe(null);
  expect(unusable("typing.next", "ctrl+j")).toBe(null);
  expect(unusable("factory.sync", "enter")).not.toBe(null);
});

test("what's saved is loaded; mistakes in it are left out", () => {
  keymap.load({ "factory.sync": ["S", "ctrl+R"], "factory.open": [], "factory.retry": ["not a key!"], "app.quit": [], "move.down": ["enter"], "no.such": ["x"], "factory.go": "g" });
  expect(keymap.overrides()).toEqual({ "factory.sync": ["S", "ctrl+r"], "factory.open": [] });
  for (const bad of [undefined, null, 3, "x"]) {
    keymap.load(bad);
    expect(keymap.overrides()).toEqual({});
  }
});
