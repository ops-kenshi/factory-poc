import { expect, test } from "bun:test";
import { BoxRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { Sidebar } from "./sidebar.ts";
import { pill } from "./text.ts";
import { theme } from "./theme.ts";

const inPill = (label: string) => pill(label, theme.lime).map((s) => s.text).join("");

test("the rail is 4 columns, the screen you're on a pill; open, it's as wide as its longest item and lies over the screen", async () => {
  const t = await createTestRenderer({ width: 40, height: 12 });
  const root = new BoxRenderable(t.renderer, { flexDirection: "row", width: "100%", height: "100%" });
  const s = new Sidebar(t.renderer, [{ name: "One" }, { name: "Longest" }]);
  const screen = new BoxRenderable(t.renderer, { flexGrow: 1 });
  for (const n of [s.rail, s.drawer, screen]) root.add(n);
  t.renderer.root.add(root);
  await t.renderOnce();
  expect([s.rail.width, screen.x, s.open]).toEqual([4, 4, false]);
  expect(t.captureCharFrame().split("\n").slice(1, 4)).toEqual([inPill("O ").padEnd(40), " ".repeat(40), " L".padEnd(40)]);

  s.mark(1);
  s.open = true;
  await t.renderOnce();
  // The border, the pill's ends, the icon, a space and the name; the screen stays where it was.
  expect([s.drawer.width, screen.x]).toEqual([13, 4]);
  expect(t.captureCharFrame().split("\n")[3]!.trimEnd()).toBe(`│${inPill("L Longest")}│`);
  t.renderer.destroy();
});
