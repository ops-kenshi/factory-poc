// Back and forward through the shell (ctrl+i / ctrl+o): following a reference and coming back to it, a quick run through
// a list as one step, and back across a screen switch.
import { expect, test } from "bun:test";
import { type DaemonClient, defaultSettings, type MachineConfig } from "@factory/core";
import { createTestRenderer } from "@opentui/core/testing";
import { mountScreen } from "./screen.ts";
import { mountShell, type ScreenDef } from "./shell.ts";

const card = (id: string, customId: string, name: string, workNumber: number | null) => ({
  projectId: "p", id, customId, name, status: "to do", statusType: null, listId: "L", url: "", dateUpdated: 1, syncedAt: 1,
  goneAt: null, triage: null, triageNote: null, workNumber, tags: [], budgetUsd: null,
});
const work = {
  id: "w", projectId: "p", number: 1, title: "Show the export button", summary: "Both cards.", rationale: "", status: "pending",
  waitingReason: null, cards: [{ cardId: "a", part: null }, { cardId: "b", part: "the API" }], stages: [], branch: null,
  prUrl: null, cardChanged: false, createdAt: 1, updatedAt: 1, budget: { usd: null, cards: 0 },
};
const answers: Record<string, unknown> = {
  "/projects": [{ id: "p", name: "demo", repoPath: "/demo" }],
  "/projects/p/settings": defaultSettings(),
  "/projects/p/cards": [card("a", "DEMO-1", "Export button is hidden", 1), card("b", "DEMO-2", "Export endpoint", 1), card("c", "DEMO-3", "Fix the logo", null), card("d", "DEMO-4", "Dark mode", null)],
  "/projects/p/works": [work],
  "/works/w": { work, jobs: [], artifacts: [] },
};
// A card's detail isn't here: as from a daemon older than it.
const get = async (path: string) => {
  if (path.endsWith("/detail")) throw new Error("404");
  return answers[path.split("?")[0]!] ?? [];
};
const client = { get, post: async () => ({}), follow: () => {} } as unknown as DaemonClient;
const REST = 600;

async function open() {
  const t = await createTestRenderer({ width: 140, height: 40, kittyKeyboard: true });
  // A second screen with nothing of its own, to go back across.
  const other: ScreenDef = { id: "logs", name: "Logs", mount: () => ({ mode: "plain", act: () => {}, unmount: () => {} }) };
  const unmount = mountShell(t.renderer, client, {} as MachineConfig, { cwd: "/", onQuit: () => {}, start: "factory", screens: [{ id: "factory", name: "Factory", mount: mountScreen }, other] });
  const press = async (...ks: string[]) => {
    for (const k of ks) {
      const [key, ctrl] = k.startsWith("ctrl+") ? [k.slice(5), true] : [k, false];
      t.mockInput.pressKey(key, { ctrl });
      await Bun.sleep(15);
    }
    await Bun.sleep(30);
    for (let i = 0; i < 3; i++) await t.renderOnce();
    return t.captureCharFrame();
  };
  // Settles on where it is (a selection is a step once it rests).
  const rest = () => Bun.sleep(REST);
  await Bun.sleep(80);
  await rest();
  return { press, rest, end: () => (unmount(), t.renderer.destroy()) };
}

// The detail's title: a work's `WO-n`, else the card's `CODE · name` in its header.
const shows = (f: string) => (f.includes("╭ [0]─WO-1") ? "WO-1" : (f.match(/DEMO-\d · /)?.[0].slice(0, 6) ?? "?"));
const inDetail = (f: string) => f.includes("go to it");

test("back returns to the work and its References cursor after following a card; forward goes to the card again", async () => {
  const s = await open();
  let f = await s.press("3", "RETURN", "j");
  expect([shows(f), inDetail(f)]).toEqual(["WO-1", true]);
  f = await s.press("RETURN");
  expect(shows(f)).toBe("DEMO-2");
  f = await s.press("ctrl+i");
  expect([shows(f), inDetail(f)]).toEqual(["WO-1", true]);
  f = await s.press("ctrl+o");
  expect(shows(f)).toBe("DEMO-2");
  // Back again, and enter on the cursor where it was: DEMO-2, not the first reference.
  f = await s.press("ctrl+i", "RETURN");
  expect(shows(f)).toBe("DEMO-2");
  // That was a new step: nothing forward of it.
  f = await s.press("ctrl+o");
  expect(f).toContain("nothing to go forward to");
  s.end();
});

test("a quick run through a list is one step once it rests; tab still goes into the detail; back across a screen switch", async () => {
  const s = await open();
  // The All tab, on its first card; then down three quickly: one step.
  let f = await s.press("]", "]");
  await s.rest();
  const first = shows(f);
  f = await s.press("j", "j", "j");
  await s.rest();
  const fourth = shows(f);
  expect(fourth).not.toBe(first);
  f = await s.press("ctrl+i");
  expect(shows(f)).toBe(first);
  f = await s.press("ctrl+o");
  expect(shows(f)).toBe(fourth);
  // A plain tab isn't ctrl+i: it goes into the detail, as ever.
  f = await s.press("TAB");
  expect(f).toContain("scroll");
  // To the other screen through the sidebar, and back to the card.
  await s.press("ctrl+s", "j", "ctrl+s");
  await s.rest();
  f = await s.press("ctrl+i");
  expect(shows(f)).toBe(fourth);
  f = await s.press("ctrl+i");
  expect(shows(f)).toBe(first);
  s.end();
});
