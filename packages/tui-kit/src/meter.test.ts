import { expect, test } from "bun:test";
import { cells, legend, splitBar } from "./meter.ts";
import { theme } from "./theme.ts";

const text = (l: { text: string }[]) => l.map((s) => s.text).join("");

test("cells add up to the width by largest remainder, and a part above 0 gets one", () => {
  expect(cells([1, 1, 1], 10)).toEqual([4, 3, 3]);
  expect(cells([1000, 1], 10)).toEqual([9, 1]);
  expect(cells([0, 5], 4)).toEqual([0, 4]);
  expect(cells([0, 0], 4)).toEqual([0, 0]);
});

test("the bar is the parts against `of`, what's left a faint track; the legend packs `● name note share` into rows", () => {
  const parts = [
    { label: "A", value: 1, color: theme.series[0]!, note: "$1" },
    { label: "B", value: 3, color: theme.series[1]!, note: "$3" },
    { label: "C", value: 0, color: theme.dim, note: "none", legendOnly: true },
  ];
  const b = splitBar(parts, 8, 8);
  expect(b.map((s) => [s.text.length, s.fg])).toEqual([[1, theme.series[0]], [3, theme.series[1]], [4, theme.quiet]]);
  expect(splitBar(parts, 8).map((s) => s.text.length)).toEqual([2, 6]);
  expect(legend(parts, 40).map(text)).toEqual(["● A $1 25%  ● B $3 75%  ● C none"]);
  expect(legend(parts, 12).map(text)).toEqual(["● A $1 25%", "● B $3 75%", "● C none"]);
  expect(legend([{ label: "x", value: 1, color: theme.dim }], 20, 300).map(text)).toEqual(["● x 0.3%"]);
});
