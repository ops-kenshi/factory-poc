// One-row-per-item list (docs/tui-theme.md "Lists"): time column, title, dim label, mark on the right edge.
// The cursor row gets the quiet background, never bold. The focused list's cursor row scrolls a long title
// sideways. Painted by hand on a plain Box, so every cell is ours.
import { BoxRenderable, type BoxOptions, type CliRenderer, type OptimizedBuffer } from "@opentui/core";
import type { Scrollable } from "./panel.ts";
import { wordHits } from "./fuzzy.ts";
import { cut, drawSegs, marked, plain, type Seg, width } from "./text.ts";
import { theme } from "./theme.ts";

export type Row = {
  id: string;
  /** A function is called on every paint, for times and spinners that move. */
  time?: Seg | (() => Seg);
  title: string;
  /** Extra segs after the title (a host name, a count), dim unless styled. */
  label?: Seg;
  /** Pills at the right, just before the mark. Left out when they'd leave the title under 10 cells. */
  pills?: Seg[];
  mark?: Seg | ((tick: number) => Seg);
  /** A table's row: these in place of the title and label, each cut to its width. The last one gets what's left. */
  cells?: { text: Seg[]; width: number }[];
};

const at = <T,>(v: T | ((n: number) => T) | undefined): T | undefined => (typeof v === "function" ? (v as (n: number) => T)(ticker.n) : v);

const TIME_W = 4;
const TICK_MS = 150;
const REST = 8;

/** One shared 150 ms tick for spinners and scrolling titles. */
export const ticker = (() => {
  const subs = new Set<(n: number) => void>();
  let n = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    get n() {
      return n;
    },
    on(fn: (n: number) => void) {
      subs.add(fn);
      timer ??= setInterval(() => {
        n++;
        for (const f of subs) f(n);
      }, TICK_MS);
      return () => {
        subs.delete(fn);
        if (!subs.size && timer) {
          clearInterval(timer);
          timer = null;
        }
      };
    },
  };
})();

export class RowList implements Scrollable {
  readonly node: BoxRenderable;
  private rows: Row[] = [];
  private cursor = 0;
  private offset = 0;
  private _focused = false;
  private marqueeStart = 0;
  private offTick: (() => void) | null = null;
  /** Said when there are no rows: why, and where to look. */
  empty = "";
  /** Words a filter matched: highlighted in titles and labels. */
  highlight: string[] = [];
  /** Shows the time column. */
  showTime = true;
  onMove?: (row: Row | undefined) => void;
  onOpen?: (row: Row) => void;

  constructor(renderer: CliRenderer, o: Omit<BoxOptions, "border"> = {}) {
    this.node = new BoxRenderable(renderer, { flexGrow: 1, ...o });
    this.node.renderAfter = (buf: OptimizedBuffer) => this.paint(buf);
    this.offTick = ticker.on(() => this.node.requestRender());
  }

  get focused() {
    return this._focused;
  }
  set focused(v: boolean) {
    this._focused = v;
    this.marqueeStart = ticker.n;
    this.node.requestRender();
  }

  get selected(): Row | undefined {
    return this.rows[this.cursor];
  }
  get length() {
    return this.rows.length;
  }

  /** Replaces the rows. The cursor stays on the same item (by id) when it's still there. */
  setRows(rows: Row[]) {
    const keep = this.rows[this.cursor]?.id;
    this.rows = rows;
    const at = keep === undefined ? -1 : rows.findIndex((r) => r.id === keep);
    const before = this.cursor;
    this.cursor = at >= 0 ? at : Math.min(this.cursor, Math.max(0, rows.length - 1));
    this.clamp();
    this.node.requestRender();
    if (at < 0 || this.cursor !== before) this.onMove?.(this.selected);
  }

  select(id: string) {
    const at = this.rows.findIndex((r) => r.id === id);
    if (at >= 0) this.moveTo(at);
  }

  move(d: number) {
    if (this.rows.length) this.moveTo(Math.max(0, Math.min(this.rows.length - 1, this.cursor + d)));
  }

  open() {
    const r = this.selected;
    if (r) this.onOpen?.(r);
  }

  private moveTo(i: number) {
    if (i === this.cursor) return;
    this.cursor = i;
    this.marqueeStart = ticker.n;
    this.clamp();
    this.node.requestRender();
    this.onMove?.(this.selected);
  }

  private clamp() {
    const h = this.node.height;
    if (h < 1) return; // not laid out yet
    if (this.cursor < this.offset) this.offset = this.cursor;
    if (this.cursor >= this.offset + h) this.offset = this.cursor - h + 1;
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, this.rows.length - h)));
  }

  scrollInfo() {
    const h = this.node.height;
    if (!this.node.visible || h < 1) return null;
    return { top: this.offset, total: this.rows.length, visible: h, y: this.node.y, height: h };
  }

  destroy() {
    this.offTick?.();
    this.offTick = null;
  }

  private paint(buf: OptimizedBuffer) {
    const { x, y } = this.node;
    const w = this.node.width;
    const h = this.node.height;
    if (w < 1 || h < 1) return;
    this.clamp();
    if (!this.rows.length) {
      if (this.empty) drawSegs(buf, [{ text: this.empty, fg: theme.dim }], x + 1, y, x + w);
      return;
    }
    for (let i = 0; i < h; i++) {
      const n = this.offset + i;
      const r = this.rows[n];
      if (!r) break;
      const row = y + i;
      const cur = n === this.cursor;
      const bg = cur ? (this._focused ? theme.quiet : theme.quieter) : undefined;
      if (bg) buf.fillRect(x, row, w, 1, bg);
      let cx = x + 1;
      const end = x + w - 1;
      if (this.showTime) {
        const time = at(r.time);
        if (time) drawSegs(buf, [time], cx, row, cx + TIME_W, bg);
        cx += TIME_W + 1;
      }
      const markX = end - 1;
      // The title comes first: the label gets what's left once the title has its width (or at least half the
      // room), and is cut with `…` to fit.
      const title = plain(r.title).replace(/[\n\t]/g, " ");
      let right = markX - 1;
      const pillsW = r.pills?.length && !r.cells ? width(r.pills) : 0;
      if (pillsW && right - pillsW - 1 - cx >= 10) {
        drawSegs(buf, r.pills!, right - pillsW, row, right, bg);
        right -= pillsW + 1;
      }
      const room = Math.max(0, right - cx);
      const mark = at(r.mark);
      if (mark) drawSegs(buf, [mark], markX, row, markX + 1, bg);
      if (r.cells) {
        r.cells.forEach((c, n) => {
          const to = n === r.cells!.length - 1 ? markX - 1 : Math.min(markX - 1, cx + c.width);
          if (cx < to) drawSegs(buf, c.text, cx, row, to, bg);
          cx += c.width + 2;
        });
        continue;
      }
      const titleW = Bun.stringWidth(title);
      const labelText = r.label ? plain(r.label.text) : "";
      const labelRoom = labelText ? Math.max(0, room - Math.min(titleW, Math.max(10, Math.ceil(room / 2))) - 2) : 0;
      const labelCut = cut(labelText, labelRoom);
      const label: Seg[] = labelRoom >= 3 ? [{ text: "  " }, ...this.marked(labelCut, { fg: theme.dim, ...r.label })] : [];
      const labelW = width(label);
      const titleRoom = Math.max(0, room - labelW);
      drawSegs(buf, this.marked(this.titleText(title, titleRoom, cur && this._focused)), cx, row, cx + titleRoom, bg);
      if (labelW) drawSegs(buf, label, right - labelW, row, right, bg);
    }
  }

  /** `text` with what `highlight` matches in it marked. */
  private marked(text: string, style: Omit<Seg, "text"> = {}): Seg[] {
    const { text: _, ...rest } = style as Seg;
    return this.highlight.length ? marked(text, wordHits(this.highlight, text), rest) : [{ ...rest, text }];
  }

  /** Cut with `…`, or on the focused cursor row scrolled one cell per tick, resting at each end. */
  private titleText(title: string, room: number, scroll: boolean): string {
    const tw = Bun.stringWidth(title);
    if (tw <= room) return title;
    if (!scroll) return cut(title, room);
    const chars = [...title];
    const over = chars.length - room;
    const cycle = over + REST;
    const t = (ticker.n - this.marqueeStart) % (2 * cycle);
    const shift = t < REST ? 0 : t < cycle ? t - REST : t < cycle + REST ? over : over - (t - cycle - REST);
    return chars.slice(Math.max(0, shift), Math.max(0, shift) + room).join("");
  }
}
