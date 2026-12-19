import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveImages } from "./images.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function setup() {
  const d = mkdtempSync(join(tmpdir(), "gh-res-"));
  dirs.push(d);
  writeFileSync(join(d, "shot.png"), "png");
  const store = { profile: join(d, "profile"), uploads: join(d, "gh", "uploads.json"), debug: join(d, "debug") };
  const calls: string[][] = [];
  const upload = async (_page: string, files: string[]) => {
    calls.push(files);
    return Object.fromEntries(files.map((f) => [f, `https://github.com/user-attachments/assets/${calls.length}`]));
  };
  return { d, store, calls, upload };
}

test("a body's images are uploaded once per repo and swapped for their links", async () => {
  const { d, store, calls, upload } = setup();
  const body = `**Proof**\n\n![it works](${d}/shot.png)\n\n![again](shot.png)`;
  const page = "https://github.com/o/r/compare/main...b?expand=1";
  const out = await resolveImages(body, d, page, store, upload);
  expect(calls).toEqual([[`${d}/shot.png`]]);
  expect(out).toBe('**Proof**\n\n<img alt="it works" src="https://github.com/user-attachments/assets/1">\n\n<img alt="again" src="https://github.com/user-attachments/assets/1">');
  // A retry finds the link it kept; another repo uploads again.
  await resolveImages(body, d, "https://github.com/o/r/pull/3", store, upload);
  expect(calls).toHaveLength(1);
  await resolveImages(body, d, "https://github.com/o/other/pull/3", store, upload);
  expect(calls).toHaveLength(2);
  expect(Object.keys(JSON.parse(readFileSync(store.uploads, "utf8")))).toHaveLength(2);
});

test("no images: no browser; a missing one stops before anything is uploaded", async () => {
  const { d, store, calls, upload } = setup();
  expect(await resolveImages("Just text", d, "https://github.com/o/r/pull/1", store, upload)).toBe("Just text");
  await expect(resolveImages(`![a](${d}/shot.png) ![b](${d}/gone.png)`, d, "https://github.com/o/r/pull/1", store, upload)).rejects.toThrow(`Image not found, nothing sent: ${d}/gone.png`);
  expect(calls).toHaveLength(0);
});
