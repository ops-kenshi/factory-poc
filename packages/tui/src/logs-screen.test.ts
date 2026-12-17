import { expect, test } from "bun:test";
import type { MachineConfig } from "@factory/core";
import { Keys } from "@factory/tui-kit";
import { BoxRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mountLogs } from "./logs-screen.ts";
import type { ScreenContext } from "./shell.ts";

test("the log follows new lines, stays put once scrolled up, and starts over when the file is emptied", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-logs-"));
  const file = join(home, "daemon.log");
  const t = await createTestRenderer({ width: 50, height: 10 });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const s = mountLogs({ renderer: t.renderer, config: { home } as MachineConfig, parent, quit: () => {} } as unknown as ScreenContext);
  const keys = new Keys(s.act);
  t.renderer.keyInput.on("keypress", (k) => {
    const id = keys.press(s.mode, k);
    if (id && id !== "waiting") s.act(id);
  });
  const frame = async () => {
    s.shown!();
    await Bun.sleep(30);
    await t.renderOnce();
    await t.renderOnce();
    return t.captureCharFrame();
  };
  expect(await frame()).toContain("No log yet");

  writeFileSync(file, Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join("") + "half");
  const first = await frame();
  expect(first).toContain("line 29");
  expect(first).not.toContain("half");
  appendFileSync(file, " done\n");
  expect(await frame()).toContain("half done");

  t.mockInput.pressKey("g");
  t.mockInput.pressKey("g");
  appendFileSync(file, "later\n");
  const top = await frame();
  expect(top).toContain("line 0");
  expect(top).not.toContain("later");
  t.mockInput.pressKey("G", { shift: true });
  appendFileSync(file, "last\n");
  expect(await frame()).toContain("last");

  writeFileSync(file, "new\n");
  const fresh = await frame();
  expect(fresh).toContain("new");
  expect(fresh).not.toContain("last");
  s.unmount();
  t.renderer.destroy();
  rmSync(home, { recursive: true });
});
