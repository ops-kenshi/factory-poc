import { expect, test } from "bun:test";
import { NativeImage } from "@opentui/core";
import { inflateSync } from "node:zlib";
import { KittyImages, kittyCommand } from "./kitty.ts";

const image = (w: number, h: number) => NativeImage.fromRgba(new Uint8Array(w * h * 4).fill(200), w, h);

test("a Kitty command is wrapped for tmux's passthrough, its escapes doubled", () => {
  expect(kittyCommand({ a: "p", i: 5 })).toBe("\x1b_Ga=p,i=5\x1b\\");
  expect(kittyCommand({ a: "t", i: 5 }, "QUJD", true)).toBe("\x1bPtmux;\x1b\x1b_Ga=t,i=5;QUJD\x1b\x1b\\\x1b\\");
});

test("an image is sent once, compressed, quietly; its placement is sent again only when its size changes", () => {
  const out: string[] = [];
  const k = new KittyImages((s) => out.push(s), false, 0x123456);
  const img = image(4, 2);
  expect(k.show(img, 10, 3)).toBe(0x123456);
  expect(k.show(img, 10, 3)).toBe(0x123456);
  expect(out).toHaveLength(2);
  expect(out[0]).toStartWith("\x1b_Ga=t,f=32,o=z,s=4,v=2,i=1193046,q=2,m=0;");
  const payload = out[0]!.slice(out[0]!.indexOf(";") + 1, -2);
  expect(new Uint8Array(inflateSync(Buffer.from(payload, "base64")))).toEqual(new Uint8Array(4 * 2 * 4).fill(200));
  expect(out[1]).toBe("\x1b_Ga=p,U=1,i=1193046,p=1,c=10,r=3,q=2\x1b\\");
  k.show(img, 12, 4);
  expect(out[2]).toBe("\x1b_Ga=p,U=1,i=1193046,p=1,c=12,r=4,q=2\x1b\\");
  // Another image: the next id.
  expect(k.show(image(1, 1), 1, 1)).toBe(0x123457);
  k.forget(img);
  expect(out.at(-1)).toBe("\x1b_Ga=d,d=I,i=1193046,q=2\x1b\\");
});

test("a large image goes in 4096-byte chunks, each but the last marked m=1", () => {
  const out: string[] = [];
  // Noise doesn't compress: several chunks.
  const px = new Uint8Array(64 * 64 * 4).map(() => Math.floor(Math.random() * 256));
  new KittyImages((s) => out.push(s), false, 7).show(NativeImage.fromRgba(px, 64, 64), 4, 2);
  const sends = out.slice(0, -1);
  expect(sends.length).toBeGreaterThan(2);
  expect(sends[0]).toContain("a=t,");
  expect(sends.slice(1).every((s) => s.startsWith("\x1b_Gq=2,"))).toBe(true);
  expect(sends.slice(0, -1).every((s) => s.includes("m=1;"))).toBe(true);
  expect(sends.at(-1)).toContain("m=0;");
});

test("a placement row is placeholder cells: the row's and column's marks, the id in the colour", () => {
  const seg = KittyImages.row(0x0a0b0c, 1, 3);
  expect([...seg.text].map((c) => c.codePointAt(0)!.toString(16))).toEqual(
    ["10eeee", "30d", "305", "305", "10eeee", "30d", "30d", "305", "10eeee", "30d", "30e", "305"],
  );
  expect(seg.fg?.toInts().slice(0, 3)).toEqual([10, 11, 12]);
});
