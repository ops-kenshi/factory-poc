import { expect, test } from "bun:test";
import { contOf, markdownRows } from "./markdown.ts";
import { type Seg, wrapSegs } from "./text.ts";

const texts = (rows: Seg[][]) => rows.map((r) => r.map((s) => s.text).join(""));
const seg = (rows: Seg[][], text: string) => rows.flat().find((s) => s.text === text);

test("Markdown becomes styled lines: headers and bold bold, code dim, links underlined, no markup left", () => {
  const rows = markdownRows("## Steps\n\nThe **export** button, `x()` and [docs](https://example.com) ~~old~~.", { width: 60 });
  expect(texts(rows)).toEqual(["Steps", "", "The export button, x() and docs old."]);
  expect(seg(rows, "Steps")?.bold).toBe(true);
  expect(seg(rows, "export")?.bold).toBe(true);
  expect(seg(rows, "x()")?.fg).toBeDefined();
  expect(seg(rows, "docs")?.underline).toBe(true);
  expect(seg(rows, "old")?.strike).toBe(true);
});

test("lists, tasks, quotes, code and tables; a wrapped item hangs under its text", () => {
  const md = "- one item long enough to wrap\n  - nested\n- [x] done\n- [ ] todo\n\n3. third\n4. fourth\n\n> said\n\n```\nlet a = 1;\n```\n\n| A | Bee |\n|---|---|\n| 1 | 2 |";
  const rows = markdownRows(md, { width: 40 });
  expect(texts(rows)).toEqual([
    "• one item long enough to wrap",
    "  • nested",
    "☑ done",
    "☐ todo",
    "",
    "3. third",
    "4. fourth",
    "",
    "│ said",
    "",
    "  let a = 1;",
    "",
    "A  Bee",
    "─  ───",
    "1  2",
  ]);
  expect(texts(wrapSegs(rows[0]!, 16, contOf(rows[0]!)))).toEqual(["• one item long", "  enough to wrap"]);
});

test("an image is its own rows, under the text it's in; a line break starts a line", () => {
  const rows = markdownRows("See\nthis ![shot.png](https://x/t1/att9/shot.png)", {
    width: 40,
    image: (src, alt) => [[{ text: `${alt} @ ${src}` }]],
  });
  expect(texts(rows)).toEqual(["See", "this", "shot.png @ https://x/t1/att9/shot.png"]);
  expect(texts(markdownRows("![a.png](u)", { width: 40 }))).toEqual(["[image] a.png"]);
});

test("control characters in the text are shown, not run", () => {
  expect(texts(markdownRows("a\u001b[31mb", { width: 40 }))).toEqual(["a�[31mb"]);
});
