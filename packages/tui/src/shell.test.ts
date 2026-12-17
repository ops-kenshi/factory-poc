import { expect, test } from "bun:test";
import type { DaemonClient, MachineConfig } from "@factory/core";
import { createTestRenderer } from "@opentui/core/testing";
import { mountShell, type ScreenDef } from "./shell.ts";

const answers: Record<string, unknown> = {
  "/projects": [{ id: "p", name: "demo", repoPath: "/demo" }, { id: "q", name: "other", repoPath: "/other" }],
  "/projects/p/cards": [{ id: "c", customId: null, name: "Invoices", status: "to do", dateUpdated: 1, url: "", workNumber: null }],
  "/projects/p/cards/descriptions": {},
  "/knowledge?project=p": { entries: [], proposed: [] },
  "/knowledge?project=q": { entries: [], proposed: [] },
};
const client = { get: async (path: string) => answers[path] ?? [] } as unknown as DaemonClient;

async function shell() {
  const t = await createTestRenderer({ width: 60, height: 12, kittyKeyboard: true });
  const log: string[] = [];
  const state = { busy: false };
  const def = (id: ScreenDef["id"]): ScreenDef => ({
    id,
    name: id,
    mount: (c) => {
      log.push(`mount ${id}`);
      return {
        mode: "plain",
        act: (a) => log.push(`${id} ${c.parent.visible} ${a}`),
        key: (k) => log.push(`${id} ${c.parent.visible} ${k.ctrl ? "ctrl+" : ""}${k.name}`),
        busy: () => state.busy,
        shown: () => log.push(`shown ${id} ${c.session.projectId}`),
        open: async (t) => void log.push(`open ${id} ${t.kind} ${t.id}`),
        run: async (r) => void log.push(`run ${id} ${r.name}`),
        unmount: () => log.push(`unmount ${id}`),
      };
    },
  });
  const unmount = mountShell(t.renderer, client, {} as MachineConfig, { cwd: "/", onQuit: () => {}, start: "snapshots", screens: [def("factory"), def("snapshots")] });
  const press = async (k: string, ctrl = false) => {
    t.mockInput.pressKey(k, { ctrl });
    await Bun.sleep(5);
    return log.splice(0);
  };
  const open = async () => {
    await t.renderOnce();
    return t.captureCharFrame().includes("snapshots");
  };
  return { t, log, state, unmount, press, open };
}

test("ctrl+s opens the sidebar, j/k in it switch screens, and ctrl+s, enter or esc close it", async () => {
  const s = await shell();
  expect(s.log.splice(0)).toEqual(["mount snapshots"]);
  expect(await s.press("j")).toEqual(["snapshots true move.down"]);
  expect(await s.open()).toBe(false);

  expect(await s.press("s", true)).toEqual([]);
  expect(await s.open()).toBe(true);
  // The last one already; then up, and up again at the top.
  expect(await s.press("j")).toEqual([]);
  expect(await s.press("k")).toEqual(["mount factory"]);
  expect(await s.press("k")).toEqual([]);
  // The screen gets no keys while it's open.
  expect(await s.press("q")).toEqual([]);
  expect(await s.open()).toBe(true);
  expect(await s.press("s", true)).toEqual([]);
  expect(await s.open()).toBe(false);
  expect(await s.press("j")).toEqual(["factory true move.down"]);

  for (const close of ["RETURN", "ESCAPE"]) {
    await s.press("s", true);
    expect(await s.open()).toBe(true);
    expect(await s.press(close)).toEqual([]);
    expect(await s.open()).toBe(false);
  }
  await s.press("s", true);
  expect(await s.press("j")).toEqual(["shown snapshots null"]);
  s.unmount();
  expect(s.log).toEqual(["unmount snapshots", "unmount factory"]);
  s.t.renderer.destroy();
});

test("ctrl+s goes to the screen while it has a popup open", async () => {
  const s = await shell();
  s.log.splice(0);
  s.state.busy = true;
  expect(await s.press("s", true)).toEqual(["snapshots true ctrl+s"]);
  expect(await s.open()).toBe(false);
  s.unmount();
  s.t.renderer.destroy();
});

test("? shows the screen's keys, then the general ones; the search stays after esc, and enter runs one", async () => {
  const s = await shell();
  s.log.splice(0);
  const frame = async () => {
    await s.t.renderOnce();
    await s.t.renderOnce();
    return s.t.captureCharFrame();
  };
  s.t.renderer.resize(80, 40);
  await s.press("?");
  let f = await frame();
  // This one has no keys of its own: only the general section.
  expect(f).toContain("General");
  expect(f).toMatch(/j {2}down +Down/);
  await s.press("/");
  for (const ch of "sidebar") await s.press(ch);
  await s.press("ESCAPE");
  f = await frame();
  expect(f).toContain("/sidebar  1 shown");
  expect(f).not.toContain("Quit");
  expect(await s.press("RETURN")).toEqual([]);
  expect(await s.open()).toBe(true);
  await s.press("ESCAPE");
  // ? closes it too, and the screen has got no keys meanwhile.
  await s.press("?");
  await s.press("?");
  expect(await frame()).not.toContain("General");
  expect(s.log).toEqual([]);
  s.unmount();
  s.t.renderer.destroy();
});

test("ctrl+p searches: a card opens on its screen, a command runs there, a project switches", async () => {
  const s = await shell();
  s.log.splice(0);
  const pick = async (query: string) => {
    await s.press("p", true);
    await Bun.sleep(10);
    for (const ch of query) await s.press(ch);
    return s.press("RETURN");
  };
  expect(await pick("invoices")).toEqual(["mount factory", "open factory card c"]);
  expect(await pick("sync")).toEqual(["run factory sync"]);
  expect(await pick("other")).toEqual(["shown factory q"]);
  expect(await pick("new snap")).toEqual(["shown snapshots q", "run snapshots new-snapshot"]);
  // Open, it has the keys: ctrl+s doesn't open the sidebar, and nothing reaches the screen.
  await s.press("p", true);
  expect(await s.press("s", true)).toEqual([]);
  await s.press("ESCAPE");
  expect(await s.press("j")).toEqual(["snapshots true move.down"]);
  // A popup on the screen has the keys first.
  s.state.busy = true;
  expect(await s.press("p", true)).toEqual(["snapshots true ctrl+p"]);
  s.unmount();
  s.t.renderer.destroy();
});
