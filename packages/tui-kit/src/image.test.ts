import { expect, test } from "bun:test";
import { fitImage, MIN_COLUMNS } from "./image.ts";

const cell = { width: 10, height: 20 };

test("a picture is drawn at its own size when it fits", () => {
  expect(fitImage({ pixels: { width: 400, height: 200 }, cell, widest: 80, tallest: 30 })).toEqual({ columns: 40, rows: 10 });
});

test("a picture too wide or too tall is scaled down as a whole, keeping its shape", () => {
  expect(fitImage({ pixels: { width: 1600, height: 400 }, cell, widest: 80, tallest: 30 })).toEqual({ columns: 80, rows: 10 });
  expect(fitImage({ pixels: { width: 400, height: 1200 }, cell, widest: 80, tallest: 30 })).toEqual({ columns: 20, rows: 30 });
});

test("a small picture is grown to a quarter of the width (MIN_COLUMNS at least), but never past the room there is", () => {
  expect(fitImage({ pixels: { width: 50, height: 50 }, cell, widest: 80, tallest: 30 })).toEqual({ columns: 20, rows: 10 });
  expect(fitImage({ pixels: { width: 50, height: 50 }, cell, widest: 40, tallest: 30 }).columns).toBe(MIN_COLUMNS);
  expect(fitImage({ pixels: { width: 50, height: 50 }, cell, widest: 8, tallest: 30 }).columns).toBe(8);
  // Grown, then held to the height there is.
  expect(fitImage({ pixels: { width: 20, height: 200 }, cell, widest: 80, tallest: 12 })).toEqual({ columns: 2, rows: 12 });
});
