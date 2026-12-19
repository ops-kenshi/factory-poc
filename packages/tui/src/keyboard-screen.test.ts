import { afterEach, expect, test } from "bun:test";
import type { DaemonClient, MachineConfig } from "@factory/core";
import { keymap } from "@factory/tui-kit";
import { createTestRenderer } from "@opentui/core/testing";
import { mountKeyboard } from "./keyboard-screen.ts";
import { mountShell } from "./shell.ts";

afterEach(() => keymap.resetAll());

async function open() {
  const t = await createTestRenderer({ width: 110, height: 24, kittyKeyboard: true });
  const saves: Record<string, string[]>[] = [];
  let quit = 0;
  const unmount = mountShell(t.renderer, {} as DaemonClient, {} as MachineConfig, {
    cwd: "/",
    onQuit: () => quit++,
    screens: [{ id: "keyboard", name: "Keyboard", mount: (c) => mountKeyboard(c, (k) => saves.push(k)) }],
  });
  const press = async (...ks: string[]) => {
    for (const k of ks) {
      const ctrl = k.startsWith("ctrl+");
      const name = ctrl ? k.slice(5) : k;
      t.mockInput.pressKey(name, { ctrl, shift: /^[A-Z]$/.test(name) });
      await Bun.sleep(5);
    }
    await t.renderOnce();
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const search = (q: string) => press("/", ...q, "ESCAPE");
  const end = () => {
    unmount();
    t.renderer.destroy();
  };
  return { press, search, saves, end, quits: () => quit };
}

test("the search stays when esc goes back to the list, and a second esc clears it", async () => {
  const s = await open();
  expect(await s.press()).toContain("1 of ");
  let f = await s.press("/", ..."factory q");
  // While typing, q is a letter.
  expect(s.quits()).toBe(0);
  expect(f).toContain("/factory q▏");
  f = await s.press("ctrl+w", ..."sync");
  expect(f).toContain("Sync now");
  expect(f).not.toContain("Retry");
  f = await s.press("ESCAPE");
  expect(f).toContain("/factory sync  1 shown");
  f = await s.press("/", "ctrl+w", "ESCAPE", "j");
  expect(f).toContain("/factory ");
  // It stayed on what it found, and moved one down.
  expect(f).toContain("22 of 25");
  f = await s.press("ESCAPE");
  expect(f).not.toContain("/factory");
  expect(f).toContain("35 of 84");
  await s.press("q");
  expect(s.quits()).toBe(1);
  s.end();
});

test("a key is recorded, shown before it's kept, and works and is saved at once", async () => {
  const s = await open();
  await s.search("factory sync");
  let f = await s.press("RETURN");
  expect(f).toContain("waiting for a key");
  f = await s.press("ctrl+k", "s");
  expect(f).toMatch(/ctrl\+k.*s/);
  expect(f).toContain("free");
  // A third press starts over.
  f = await s.press("S");
  expect(f).not.toContain("ctrl+k");
  f = await s.press("RETURN");
  expect(s.saves).toEqual([{ "factory.sync": ["S"] }]);
  expect(f).toContain("•");

  // Another one, then the first is removed.
  await s.press("a", "ctrl+r", "RETURN");
  expect(s.saves.at(-1)).toEqual({ "factory.sync": ["S", "ctrl+r"] });
  f = await s.press("d");
  expect(f).toContain("Remove which key");
  await s.press("RETURN");
  expect(s.saves.at(-1)).toEqual({ "factory.sync": ["ctrl+r"] });
  await s.press("r");
  expect(s.saves.at(-1)).toEqual({});
  // esc leaves it.
  await s.press("RETURN", "z", "ESCAPE");
  expect(s.saves.length).toBe(4);
  s.end();
});

test("a key that's taken is swapped when you say so", async () => {
  const s = await open();
  await s.search("factory sync");
  let f = await s.press("RETURN", "s");
  expect(f).toContain("used by “Stop a work's running stage” (Factory)");
  f = await s.press("RETURN");
  expect(f).toContain("Swap, so it gets r?");
  await s.press("ESCAPE");
  expect(s.saves).toEqual([]);
  await s.press("RETURN", "s", "RETURN", "RETURN");
  expect(s.saves).toEqual([{ "factory.sync": ["s"], "factory.stop": ["r"] }]);
  // All back, which asks first with No under the cursor.
  await s.press("R", "RETURN");
  expect(s.saves.length).toBe(1);
  await s.press("R", "k", "RETURN");
  expect(s.saves.at(-1)).toEqual({});
  s.end();
});

test("a row found by its key stays when that key changes", async () => {
  const s = await open();
  await s.search("factory ,");
  const f = await s.press("RETURN", "S", "RETURN");
  expect(f).toContain("/factory ,  1 shown");
  expect(f).toMatch(/Settings +Factory +S /);
  s.end();
});

test("? lists this screen's keys before the general ones, as they are now", async () => {
  const s = await open();
  keymap.give("keyboard.add", "a", "A");
  let f = await s.press("?");
  expect(f).toMatch(/A +Add a key/);
  expect(f.indexOf("Add a key")).toBeLessThan(f.indexOf("General"));
  expect(f).not.toContain("Sync now  ");
  // Enter on one does it.
  f = await s.press("/", ..."add a key", "RETURN");
  expect(f).toContain("waiting for a key");
  s.end();
});

test("moving with a changed key, and a hint that follows it", async () => {
  const s = await open();
  keymap.give("move.down", "j", "n");
  expect(await s.press("n")).toContain("2 of ");
  expect(await s.press("j")).toContain("2 of ");
  expect(await s.press()).toContain("n/k move");
  s.end();
});
