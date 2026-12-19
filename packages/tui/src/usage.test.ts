import { expect, test } from "bun:test";
import { theme } from "@factory/tui-kit";
import { timeLeft, usageSegs, usedColor } from "./usage.ts";

const MIN = 60_000;
const text = (s: { text: string }[]) => s.map((x) => x.text).join("");

test("time left reads like the Claude Code status line", () => {
  expect([45 * MIN, 60 * MIN, 61 * MIN, 4 * 60 * MIN + 2 * MIN, 2 * 1440 * MIN + 4 * 60 * MIN + 5 * MIN, 1440 * MIN, 0].map(timeLeft)).toEqual([
    "45mins", "1hr", "1hr 1min", "4hrs 2mins", "2 days 4hrs", "1 day", "0mins",
  ]);
});

test("the 5-hour window in brackets, then the week, each coloured by how much is used", () => {
  const now = 1_000_000_000;
  const segs = usageSegs({ fiveHour: { used: 29.4, resetsAt: now + 3 * 60 * MIN + 2 * MIN }, sevenDay: { used: 85, resetsAt: now + 5 * 1440 * MIN + 21 * 60 * MIN }, seenAt: now }, now);
  expect(text(segs)).toBe("[29% 3hrs 2mins] 85% 5 days 21hrs");
  expect(segs.find((s) => s.text === "29%")!.fg).toBe(theme.blue);
  expect(segs.find((s) => s.text === "85%")!.fg).toBe(theme.failure);
  expect([0, 19, 20, 40, 60, 80, 100, 130].map(usedColor)).toEqual([theme.focus, theme.focus, theme.blue, theme.yellow, theme.pending, theme.failure, theme.failure, theme.failure]);
  // Past a reset, what was seen is no longer so; nothing seen, nothing shown.
  expect(text(usageSegs({ fiveHour: { used: 90, resetsAt: now - 1 }, sevenDay: null, seenAt: now }, now))).toBe("[reset]");
  expect(usageSegs({ fiveHour: null, sevenDay: null, seenAt: null }, now)).toEqual([]);
  expect(usageSegs(null, now)).toEqual([]);
});
