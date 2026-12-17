import { expect, test } from "bun:test";
import { BoxRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { Modals } from "./modals.ts";
import { marked } from "./text.ts";
import { theme } from "./theme.ts";

test("the palette: typing searches, ctrl+n/p move, the side arrows and tab switch filters, enter picks", async () => {
  const t = await createTestRenderer({ width: 110, height: 30, kittyKeyboard: true });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  t.renderer.keyInput.on("keypress", (k) => m.key(k));
  const asked: string[] = [];
  const browsed: string[] = [];
  let names = ["one", "two", "three"];
  const source = {
    filters: ["All", "Cards", "Works"],
    search: (q: string, f: number) => {
      asked.push(`${f}:${q}`);
      return names.filter((n) => n.includes(q)).map((n) => ({ id: n, title: n, label: "card", detail: { title: `about ${n}`, rows: [[{ text: "text" }]] } }));
    },
  };
  const press = async (k: string, mods: { ctrl?: boolean; shift?: boolean } = {}) => {
    t.mockInput.pressKey(k, mods);
    await Bun.sleep(5);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const p = m.palette("Search", source, { placeholder: "cards…", browse: (r) => browsed.push(r.id) });
  expect(await press("n", { ctrl: true })).toContain("about two");
  const last = await press("n", { ctrl: true });
  expect(last).toContain("about three");
  expect(last).toContain("3 of 3");
  expect(await press("p", { ctrl: true })).toContain("about two");
  await press("o", { ctrl: true });
  expect(browsed).toEqual(["two"]);

  // More came in: the cursor stays on its result.
  names = ["zero", ...names];
  p.refresh();
  await t.renderOnce();
  expect(t.captureCharFrame()).toContain("3 of 4");

  asked.length = 0;
  // Right, right, right (round to the first), left.
  await press("ARROW_RIGHT");
  await press("TAB");
  await press("TAB");
  await press("ARROW_LEFT");
  expect(asked).toEqual(["1:", "2:", "0:", "2:"]);
  // Letters that move in a list are typed here.
  const typed = await press("n");
  expect(typed).toContain("› n▏");
  expect(typed).toContain("about one");
  expect(await press("x")).toContain("nothing matches");
  // ctrl+w takes the word back.
  expect(await press("w", { ctrl: true })).toContain("cards…");
  await press("t");
  await press("RETURN");
  expect((await p.picked)?.id).toBe("two");
  expect(m.open).toBe(false);

  const q = m.palette("Search", source);
  await press("ESCAPE");
  expect(await q.picked).toBeNull();
  t.renderer.destroy();
});

test("the detail starts at its first match and scrolls; both boxes have a thumb when there's more; the filter joins the lines", async () => {
  const t = await createTestRenderer({ width: 110, height: 30, kittyKeyboard: true });
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const m = new Modals(t.renderer, parent);
  t.renderer.keyInput.on("keypress", (k) => m.key(k));
  const rows = Array.from({ length: 20 }, (_, i) => (i === 9 ? marked(`line ${i}`, [0]) : [{ text: `line ${i}` }]));
  const frame = async () => {
    await Bun.sleep(5);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  m.palette("Search", { filters: ["All", "Cards"], search: () => Array.from({ length: 30 }, (_, i) => ({ id: `${i}`, title: `result ${i}`, detail: { title: "about", rows } })) });
  const at = await frame();
  const shown = (f: string) => [...f.matchAll(/line (\d+)/g)].map((x) => Number(x[1]));
  expect(shown(at)).toEqual([8, 9, 10, 11, 12]);
  expect(at.match(/result \d+ .*▐/)).not.toBeNull();
  expect(at.match(/line \d+ .*▐/)).not.toBeNull();
  // The list's in the border's green, the detail's in the dim green, so it shows on a border at rest.
  const thumbs = new Set(t.captureSpans().lines.flatMap((l) => l.spans.filter((x) => x.text.includes("▐")).map((x) => `${x.fg.toInts()}`)));
  expect([...thumbs]).toEqual([`${theme.focus.toInts()}`, `${theme.focusDim.toInts()}`]);
  // The active filter and its half blocks are the border's colour.
  const spans = t.captureSpans().lines.flatMap((l) => l.spans);
  expect(`${spans.find((x) => x.text.includes("▄"))!.fg.toInts()}`).toBe(`${theme.focus.toInts()}`);
  expect(`${spans.find((x) => x.text.trim() === "All")!.bg.toInts()}`).toBe(`${theme.focus.toInts()}`);
  expect(at).toContain("├─▄▄▄▄▄─");
  expect(at).toContain("├─▀▀▀▀▀─");
  t.mockInput.pressKey("d", { ctrl: true });
  expect(shown(await frame())).toEqual([13, 14, 15, 16, 17]);
  for (let i = 0; i < 5; i++) t.mockInput.pressKey("u", { ctrl: true });
  expect(shown(await frame())).toEqual([0, 1, 2, 3, 4]);
  t.mockInput.pressKey("ARROW_RIGHT");
  expect(await frame()).toContain("├──────▄▄▄▄▄▄▄─");
  t.renderer.destroy();
});
