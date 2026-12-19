// Each list's `/` filter: typed after the panel's name, kept while you're elsewhere, cleared by esc in that list only.
import { expect, test } from "bun:test";
import { type DaemonClient, defaultSettings, type MachineConfig } from "@factory/core";
import { BoxRenderable, type KeyEvent } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { Keys } from "@factory/tui-kit";
import { mountScreen } from "./screen.ts";

const card = (id: string, customId: string, name: string) => ({
  projectId: "p", id, customId, name, status: "to do", statusType: null, listId: "L", url: `https://app.clickup.com/t/${id}`,
  dateUpdated: 1, syncedAt: 1, goneAt: null, triage: null, triageNote: null, workNumber: null, tags: [], budgetUsd: null,
});

async function open() {
  const t = await createTestRenderer({ width: 140, height: 40, kittyKeyboard: true });
  const answers: Record<string, unknown> = {
    "/projects": [{ id: "p", name: "demo", repoPath: "/demo" }],
    "/projects/p/settings": defaultSettings(),
    "/projects/p/cards": [card("a", "DEMO-1", "Export button is hidden"), card("b", "DEMO-2", "Export endpoint"), card("c", "DEMO-3", "Fix the logo")],
  };
  const client = {
    get: async (path: string) => {
      if (path.includes("/detail")) throw new Error("not here");
      return answers[path.split("?")[0]!] ?? [];
    },
    post: async () => ({}), patch: async () => ({}), follow: () => {},
  } as unknown as DaemonClient;
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const screen = mountScreen({ renderer: t.renderer, client, config: {} as MachineConfig, parent, session: { projectId: "p" }, cwd: "/", quit: () => {} });
  const pressed = new Keys((id) => screen.act(id));
  t.renderer.keyInput.on("keypress", (k: KeyEvent) => {
    const id = screen.busy?.() ? null : pressed.press("factory", k);
    if (id === "waiting") return;
    if (id) screen.act(id);
    else screen.key?.(k);
  });
  const press = async (...ks: string[]) => {
    for (const k of ks) {
      t.mockInput.pressKey(k);
      await Bun.sleep(15);
    }
    for (let i = 0; i < 3; i++) await t.renderOnce();
    return t.captureCharFrame();
  };
  await Bun.sleep(50);
  return { press, end: () => (screen.unmount(), t.renderer.destroy()) };
}

// The left side of the frame: the lists.
const lists = (frame: string) => frame.split("\n").map((l) => l.slice(0, 58)).join("\n");

test("/ filters the focused list, its text after the panel's name", async () => {
  const s = await open();
  let f = lists(await s.press("4", "]", "]", "/", "e", "x", "p"));
  expect(f).toContain("Cards /exp▏");
  expect(f).toContain("DEMO-1 Export button is hidden");
  expect(f).toContain("DEMO-2 Export endpoint");
  expect(f).not.toContain("DEMO-3");
  expect(f).toContain("2 of 3");
  // Two words: both must match, in any order.
  f = lists(await s.press(" ", "o", "n", "i", "d", "n", "e", "BACKSPACE", "BACKSPACE", "BACKSPACE", "BACKSPACE", "BACKSPACE", "BACKSPACE", "e", "n", "d"));
  expect(f).toContain("Cards /exp end▏");
  expect(f).not.toContain("DEMO-1");
  expect(f).toContain("DEMO-2 Export endpoint");
  // Enter keeps it, without the text cursor.
  f = lists(await s.press("RETURN"));
  expect(f).toContain("Cards /exp end ");
  expect(f).not.toContain("▏");
  s.end();
});

test("esc clears the filter only in the list that has it", async () => {
  const s = await open();
  await s.press("4", "]", "]", "/", "l", "o", "g", "o", "RETURN");
  // Elsewhere, esc leaves it.
  let f = lists(await s.press("3", "ESCAPE"));
  expect(f).toContain("Cards /logo");
  expect(f).not.toContain("DEMO-1");
  // In Cards, it clears it.
  f = lists(await s.press("4", "ESCAPE"));
  expect(f).not.toContain("/logo");
  expect(f).toContain("DEMO-1");
  s.end();
});

test("esc while typing clears it; a list with nothing matching says so", async () => {
  const s = await open();
  let f = lists(await s.press("4", "]", "]", "/", "z", "z"));
  expect(f).toContain("Nothing matches /zz.");
  f = lists(await s.press("ESCAPE"));
  expect(f).not.toContain("/zz");
  expect(f).toContain("DEMO-3 Fix the logo");
  s.end();
});
