// Pictures in a text panel: sized as cards sizes them (fitImage), drawn over rows the text leaves blank (ImageSlots).
// OpenTUI picks how to draw them: Kitty graphics where the terminal has them, else Sixel, else coloured half cells.
import { type CliRenderer, ImageRenderable, NativeImage, type Renderable } from "@opentui/core";

// A picture's least size in cells, whatever its own: narrower or shorter and it can't be made out.
export const MIN_COLUMNS = 12;
export const MIN_ROWS = 2;

export type Size = { width: number; height: number };

// The largest side a picture is kept at: bigger ones are scaled down (a terminal never shows more).
const LARGEST = 1600;

// An image file's pixels, decoded in full now (raw RGBA), scaled down past LARGEST. Throws when they can't be read:
// a picture drawn straight from the decoder can fail at draw time, and a failed frame stops the whole screen.
export function decodeImage(bytes: Uint8Array): NativeImage {
  let image = NativeImage.decode(bytes);
  try {
    const side = Math.max(image.width, image.height);
    if (side > LARGEST) {
      const smaller = image.resize({ width: Math.max(1, Math.round((image.width * LARGEST) / side)), height: Math.max(1, Math.round((image.height * LARGEST) / side)) });
      image.dispose();
      image = smaller;
    }
    const raw = image.raw("rgba8");
    return NativeImage.fromRgba(new Uint8Array(raw.data), raw.width, raw.height, raw.stride);
  } finally {
    image.dispose();
  }
}

// The terminal's cell in pixels, from its pixel size; 10x20 when it doesn't say (cards' fallback too).
export function cellSize(renderer: CliRenderer): Size {
  const r = renderer.resolution;
  if (r && r.width > 0 && r.height > 0 && renderer.width > 0 && renderer.height > 0) {
    const cell = { width: r.width / renderer.width, height: r.height / renderer.height };
    if (cell.width >= 1 && cell.height >= 1) return cell;
  }
  return { width: 10, height: 20 };
}

// The picture at its own size (its pixels in the terminal's cells), held within bounds that follow the room there
// is: no wider than `widest`, no taller than `tallest`, no narrower than a quarter of `widest` (MIN_COLUMNS at least)
// so a small one still reads. Scaled as a whole either way, so it keeps its shape. In cells.
export function fitImage(o: { pixels: Size; cell: Size; widest: number; tallest: number }): { columns: number; rows: number } {
  const widest = Math.max(1, Math.floor(o.widest));
  const tallest = Math.max(MIN_ROWS, Math.floor(o.tallest));
  const narrowest = Math.min(widest, Math.max(MIN_COLUMNS, Math.floor(widest / 4)));
  let columns = o.pixels.width / o.cell.width;
  let rows = o.pixels.height / o.cell.height;
  if (columns < narrowest) {
    rows = (rows * narrowest) / columns;
    columns = narrowest;
  }
  const shrink = Math.min(1, widest / columns, tallest / rows);
  return { columns: Math.max(1, Math.round(columns * shrink)), rows: Math.max(MIN_ROWS, Math.round(rows * shrink)) };
}

// One picture to show: at `left`/`top` (cells, in the parent), `width` x `height` cells, showing its rows `from` to
// `to` (of `rows`) when it's scrolled partly out of view.
export type ImageSlot = { id: string; image: NativeImage; left: number; top: number; width: number; rows: number; from: number; to: number };

// The pictures over a panel's text, kept by id between draws (so one isn't decoded or sent again as it scrolls).
export class ImageSlots {
  private shown = new Map<string, { node: ImageRenderable; key: string }>();

  constructor(
    private renderer: CliRenderer,
    private parent: Renderable,
  ) {}

  place(slots: ImageSlot[]): void {
    const keep = new Set(slots.map((s) => s.id));
    for (const [id, s] of this.shown) {
      if (keep.has(id)) continue;
      this.parent.remove(s.node);
      s.node.destroyRecursively();
      this.shown.delete(id);
    }
    for (const s of slots) {
      const height = s.to - s.from;
      const { width: w, height: h } = s.image;
      // The rows in view, as the image's own pixel rows.
      const top = Math.round((s.from / s.rows) * h);
      const crop = { left: 0, top, width: w, height: Math.max(1, Math.min(h - top, Math.round((height / s.rows) * h))) };
      const key = `${s.left},${s.top},${s.width},${height},${crop.top},${crop.height}`;
      let got = this.shown.get(s.id);
      if (got && got.node.source !== s.image) {
        this.parent.remove(got.node);
        got.node.destroyRecursively();
        got = undefined;
      }
      if (!got) {
        const node = new ImageRenderable(this.renderer, { source: s.image, fit: "fill", position: "absolute", left: s.left, top: s.top, width: s.width, height, crop });
        this.parent.add(node);
        this.shown.set(s.id, { node, key });
        continue;
      }
      if (got.key === key) continue;
      Object.assign(got.node, { left: s.left, top: s.top, width: s.width, height });
      got.node.crop = crop;
      got.key = key;
    }
  }

  clear(): void {
    this.place([]);
  }
}
