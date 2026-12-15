import { expect, test } from "bun:test";
import { fileIcon, folderIcon, spaceIcon } from "./icons.ts";
import { theme } from "./theme.ts";

test("files get an icon by name, then extension, else a plain file; none without a Nerd Font", () => {
  const was = theme.nerdFont;
  theme.nerdFont = true;
  expect(fileIcon("index.ts")?.fg).toBe(theme.blue);
  expect(fileIcon("Dockerfile")?.glyph).toBe("");
  expect(fileIcon(".env.local")?.fg).toBe(theme.yellow);
  expect(fileIcon("notes")?.glyph).toBe("");
  expect(folderIcon(true)?.glyph).not.toBe(folderIcon(false)?.glyph);
  expect(spaceIcon()?.fg).toBe(theme.dim);
  theme.nerdFont = false;
  expect(fileIcon("index.ts")).toBeUndefined();
  expect(folderIcon()).toBeUndefined();
  theme.nerdFont = was;
});
