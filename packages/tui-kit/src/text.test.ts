import { expect, test } from "bun:test";
import { type Seg, wrapSegs } from "./text.ts";

const texts = (rows: Seg[][]) => rows.map((r) => r.map((s) => s.text).join(""));

test("wrapSegs breaks at spaces, keeps styles and the leading indent, and splits long words", () => {
  expect(texts(wrapSegs([{ text: "That folder has files in it, so factory creates a new folder" }], 30))).toEqual([
    "That folder has files in it,",
    "so factory creates a new",
    "folder",
  ]);
  const rows = wrapSegs([{ text: "  " }, { text: "/Users/someone/dev/a-rather-long-repo-name", bold: true }], 20);
  expect(texts(rows)).toEqual(["  /Users/someone/dev", "/a-rather-long-repo-", "name"]);
  expect(rows.flat().filter((s) => s.text.includes("/")).every((s) => s.bold)).toBe(true);
  expect(wrapSegs([], 10)).toEqual([[]]);
  expect(texts(wrapSegs([{ text: "fits" }, { text: " exactly", bold: true }], 13))).toEqual(["fits exactly"]);
});

test("wrapSegs starts wrapped rows with `cont`, unless it would take half the row", () => {
  const line = [{ text: "• " }, { text: "one item long enough to wrap" }];
  expect(texts(wrapSegs(line, 16, [{ text: "  " }]))).toEqual(["• one item long", "  enough to wrap"]);
  expect(texts(wrapSegs([{ text: "│ said it twice over" }], 10, [{ text: "│ " }]))).toEqual(["│ said it", "│ twice", "│ over"]);
  expect(texts(wrapSegs([{ text: "aa bb" }], 4, [{ text: "   " }]))).toEqual(["aa", "bb"]);
});
