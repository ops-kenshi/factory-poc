import { expect, test } from "bun:test";
import { History, type Place } from "./history.ts";

const at = (key: string, state: unknown = null, blank = false): Place => ({ screen: "factory", key, state, blank });
const keys = (ps: Place[]) => ps.map((p) => p.key);

test("jumps are steps at once; back and forward move between them; a new step clears forward", () => {
  const h = new History();
  h.moved(at("a"), true);
  h.moved(at("b"), true);
  h.moved(at("c"), true);
  expect(keys(h.back)).toEqual(["a", "b"]);
  expect(h.goBack()?.key).toBe("b");
  expect(h.goBack()?.key).toBe("a");
  expect(h.goBack()).toBeNull();
  expect(h.current?.key).toBe("a");
  expect(h.goForward()?.key).toBe("b");
  expect(keys(h.forward)).toEqual(["c"]);
  h.moved(at("d"), true);
  expect(h.forward).toEqual([]);
  expect(keys(h.back)).toEqual(["a", "b"]);
  expect(h.goForward()).toBeNull();
  h.dispose();
});

test("the same thing looked at another way updates the current place, not a step", () => {
  const h = new History();
  h.moved(at("a", { tab: 0 }), true);
  h.moved(at("b", { tab: 0 }), true);
  h.moved(at("b", { tab: 2 }));
  expect(keys(h.back)).toEqual(["a"]);
  expect(h.current?.state).toEqual({ tab: 2 });
  // Going back and forward again comes back to it as it was last.
  h.goBack();
  expect(h.goForward()?.state).toEqual({ tab: 2 });
  h.dispose();
});

test("a selection is a step once it rests; passing through others on the way isn't", async () => {
  const h = new History({ restMs: 30 });
  h.moved(at("a"), true);
  h.moved(at("b"));
  h.moved(at("c"));
  h.moved(at("d"));
  expect(h.current?.key).toBe("a");
  await Bun.sleep(60);
  expect(h.current?.key).toBe("d");
  expect(keys(h.back)).toEqual(["a"]);
  // Back before it rests takes the step first, then goes back from it.
  h.moved(at("e"));
  expect(h.goBack()?.key).toBe("d");
  expect(keys(h.forward)).toEqual(["e"]);
  // Moving back onto where you are drops the resting one.
  h.moved(at("f"));
  h.moved(at("d"));
  await Bun.sleep(60);
  expect(h.current?.key).toBe("d");
  expect(keys(h.forward)).toEqual(["e"]);
  h.dispose();
});

test("a blank place (nothing selected yet) is replaced, not kept; the stacks are capped", () => {
  const h = new History({ cap: 3 });
  h.moved(at("start", null, true), true);
  h.moved(at("a"), true);
  expect(h.back).toEqual([]);
  for (const k of ["b", "c", "d", "e"]) h.moved(at(k), true);
  expect(keys(h.back)).toEqual(["b", "c", "d"]);
  h.dispose();
});
