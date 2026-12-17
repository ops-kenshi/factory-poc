// A bordered panel whose border carries its title, its tabs, its scrollbar and its separators
// (docs/tui-theme.md "Borders"). OpenTUI's Box draws the plain rounded or heavy border. Everything on it is
// painted afterwards in renderAfter, because a Box title is a single plain string.
import { BoxRenderable, type BoxOptions, type CliRenderer, type OptimizedBuffer, type Renderable, type RGBA } from "@opentui/core";
import { drawSegs, type Seg, width } from "./text.ts";
import { theme } from "./theme.ts";

/** Anything that scrolls and can report where it is: an OutputLog's ScrollBox, a RowList. */
export interface Scrollable {
  scrollInfo(): { top: number; total: number; visible: number; y: number; height: number } | null;
}

/** The scroll thumb, `▐` on the border at `x` beside what's in view. Nothing when it all fits. */
export function drawThumb(buf: OptimizedBuffer, x: number, i: NonNullable<ReturnType<Scrollable["scrollInfo"]>>, color: RGBA) {
  if (i.total <= i.visible || i.height < 1) return;
  const len = Math.max(1, Math.round((i.height * i.visible) / i.total));
  const pos = Math.round(((i.height - len) * Math.min(i.top, i.total - i.visible)) / (i.total - i.visible));
  for (let n = 0; n < len; n++) buf.drawText("▐", x, i.y + pos + n, color);
}

export type PanelOptions = {
  name: string;
  /** The key that jumps here, shown as `[1]─Name`. */
  key?: string;
  tabs?: string[];
  box?: Omit<BoxOptions, "border" | "borderStyle" | "borderColor" | "title">;
};

export class Panel {
  readonly node: BoxRenderable;
  name: string;
  key?: string;
  tabs: string[];
  tab = 0;
  /** Bottom-right text on the border, such as `3 of 40`. */
  footer = "";
  private _focused = false;
  private _waiting = false;
  private scrollables: Scrollable[] = [];
  private rules: Renderable[] = [];
  /** Separators inside a child's text (a thread's comments): rows counted from `of`'s top, drawn like rule(). */
  textRules: { of: Renderable; rows: number[] } | null = null;

  constructor(private renderer: CliRenderer, o: PanelOptions) {
    this.name = o.name;
    this.key = o.key;
    this.tabs = o.tabs ?? [];
    this.node = new BoxRenderable(renderer, { flexDirection: "column", ...o.box, border: true, borderStyle: "rounded", borderColor: theme.border });
    this.node.renderAfter = (buf: OptimizedBuffer) => this.paint(buf);
  }

  get focused() {
    return this._focused;
  }
  set focused(v: boolean) {
    this._focused = v;
    this.restyle();
  }
  /** Something here waits for the user (an approval): heavy amber, over focus. */
  get waiting() {
    return this._waiting;
  }
  set waiting(v: boolean) {
    this._waiting = v;
    this.restyle();
  }

  /** The colour the border is drawn in right now. */
  get color() {
    return this._waiting ? theme.waiting : this._focused ? theme.focus : theme.border;
  }

  add(child: Renderable) {
    this.node.add(child);
    return child;
  }

  /** The thumb for `s` is drawn on the right border, beside its rows. */
  scrollsWith(...s: Scrollable[]) {
    this.scrollables.push(...s);
  }

  /** A separator row that joins the border: `├────┤`. Add the returned renderable where the line goes. */
  rule(): Renderable {
    const r = new BoxRenderable(this.renderer, { height: 1, flexShrink: 0 });
    this.rules.push(r);
    return r;
  }

  setTab(i: number) {
    if (!this.tabs.length) return;
    this.tab = (i + this.tabs.length) % this.tabs.length;
    this.node.requestRender();
  }

  private restyle() {
    this.node.borderStyle = this._waiting ? "heavy" : "rounded";
    this.node.borderColor = this.color;
    this.node.requestRender();
  }

  private paint(buf: OptimizedBuffer) {
    const { x, y } = this.node;
    const w = this.node.width;
    const h = this.node.height;
    if (w < 4 || h < 2) return;
    const color = this.color;
    const heavy = this._waiting;
    const right = x + w - 1;

    // Title on the left: ` [1]─Name `, tabs on the right: ` One · Two `.
    const title: Seg[] = [{ text: " " }];
    if (this.key) title.push({ text: `[${this.key}]`, fg: color, bold: this._focused }, { text: heavy ? "━" : "─", fg: color });
    title.push({ text: this.name, bold: true }, { text: " " });
    const tabs: Seg[] = [];
    if (this.tabs.length) {
      tabs.push({ text: " " });
      this.tabs.forEach((t, i) => {
        if (i > 0) tabs.push({ text: " · ", fg: theme.dim });
        tabs.push(i === this.tab ? { text: t, bold: true } : { text: t, fg: theme.dim });
      });
      tabs.push({ text: " " });
    }
    const tabsW = width(tabs);
    const titleEnd = drawSegs(buf, title, x + 1, y, right - (tabsW && tabsW + 2 < w - width(title) ? tabsW + 1 : 0));
    if (tabsW && titleEnd + 1 + tabsW < right) drawSegs(buf, tabs, right - tabsW, y, right);

    // Separators joined to the border.
    const join = (row: number) => {
      if (row <= y || row >= y + h - 1) return;
      buf.drawText((heavy ? "┣" : "├") + (heavy ? "━" : "─").repeat(w - 2) + (heavy ? "┫" : "┤"), x, row, color);
    };
    for (const r of this.rules) if (r.visible) join(r.y);
    if (this.textRules?.of.visible) for (const n of this.textRules.rows) join(this.textRules.of.y + n);

    // Scroll thumbs on the right border, each beside its own rows.
    for (const s of this.scrollables) {
      const i = s.scrollInfo();
      if (i) drawThumb(buf, right, i, this._focused || this._waiting ? color : theme.focusDim);
    }

    // Footer, bottom right.
    if (this.footer) {
      const f: Seg[] = [{ text: ` ${this.footer} `, fg: theme.dim }];
      const fw = width(f);
      if (fw + 4 < w) drawSegs(buf, f, right - fw - 1, y + h - 1, right);
    }
  }
}
