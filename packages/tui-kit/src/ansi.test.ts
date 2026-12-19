import { expect, test } from "bun:test";
import { ansiSegs } from "./ansi.ts";
import { theme } from "./theme.ts";

test("colour codes become the theme's colours, dim and bold kept, other escapes dropped", () => {
  const segs = ansiSegs("\x1b[2m▸ Read a.ts\x1b[22m then \x1b[1m\x1b[31mfailed\x1b[39m\x1b[22m \x1b[32mok\x1b[0m\x1b[K end");
  expect(segs).toEqual([
    { text: "▸ Read a.ts", fg: theme.dim },
    { text: " then " },
    { text: "failed", fg: theme.failure, bold: true },
    { text: " " },
    { text: "ok", fg: theme.focus },
    { text: " end" },
  ]);
  expect(ansiSegs("\x1b[33m?\x1b[39m \x1b[38;5;208mx\x1b[0m")).toEqual([{ text: "?", fg: theme.waiting }, { text: " " }, { text: "x" }]);
  expect(ansiSegs("plain")).toEqual([{ text: "plain" }]);
});
