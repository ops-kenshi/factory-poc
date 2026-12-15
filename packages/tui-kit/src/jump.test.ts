import { expect, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import { GG_MS, JUMP_ROWS, Jumps } from "./jump.ts";

const key = (sequence: string, o: { ctrl?: boolean; shift?: boolean } = {}) =>
  ({ name: sequence.toLowerCase(), sequence, ctrl: !!o.ctrl, shift: !!o.shift, meta: false }) as unknown as KeyEvent;

test("gg is two g's in a row; G, ctrl-d and ctrl-u move at once; other keys are left alone", () => {
  const j = new Jumps();
  expect(j.of(key("g"))).toBe("g");
  expect(j.of(key("g"))).toBe(-Infinity);
  expect(j.of(key("g"))).toBe("g");
  expect(j.of(key("j"))).toBeNull();
  // The key in between forgot the first g.
  expect(j.of(key("g"))).toBe("g");
  expect(j.of(key("G", { shift: true }))).toBe(Infinity);
  expect(j.of(key("d", { ctrl: true }))).toBe(JUMP_ROWS);
  expect(j.of(key("u", { ctrl: true }))).toBe(-JUMP_ROWS);
  expect(j.of(key("d"))).toBeNull();
});

test("a second g after GG_MS is a new first g", async () => {
  const j = new Jumps();
  expect(j.of(key("g"))).toBe("g");
  await Bun.sleep(GG_MS + 20);
  expect(j.of(key("g"))).toBe("g");
});
