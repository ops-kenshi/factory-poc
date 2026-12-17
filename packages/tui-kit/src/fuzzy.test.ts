import { expect, test } from "bun:test";
import { fuzzy, wordHits } from "./fuzzy.ts";

const best = (q: string, texts: string[]) =>
  texts.flatMap((t) => { const h = fuzzy(q, t); return h ? [{ t, s: h.score }] : []; }).sort((a, b) => b.s - a.s).map((x) => x.t);

test("letters match in order, in any case; every word must match, in any order", () => {
  expect(fuzzy("csv", "Add CSV export")?.at).toEqual([4, 5, 6]);
  expect(fuzzy("vsc", "Add CSV export")).toBeNull();
  expect(fuzzy("export add", "Add CSV export")?.at).toEqual([0, 1, 2, 8, 9, 10, 11, 12, 13]);
  expect(fuzzy("export nope", "Add CSV export")).toBeNull();
  expect(fuzzy("  ", "anything")).toEqual({ score: 0, at: [] });
});

test("a run of letters and the start of a word beat letters spread out", () => {
  expect(best("log", ["Pull or go", "Catalog", "Logs"])).toEqual(["Logs", "Catalog", "Pull or go"]);
  // The better place in one text wins over the first one.
  expect(fuzzy("ex", "take the export")?.at).toEqual([9, 10]);
});

test("wordHits finds whole pieces only", () => {
  expect(wordHits(["or"], "Orders for")).toEqual([0, 1, 8, 9]);
  expect(wordHits(["odr"], "Orders")).toEqual([]);
});
