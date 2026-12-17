// The popup box (docs/tui-theme.md "Popups and prompts"): a rounded border, green, or amber for a question. Its title
// is bold on the top border at the left, with optional dim text (such as a browser's folder) at the right end of it.
// Its keys are a dim, right-aligned last row inside.
import { BoxRenderable, type BoxOptions, type CliRenderer, type OptimizedBuffer, TextRenderable } from "@opentui/core";
import { cutLeft } from "./browse.ts";
import { drawThumb } from "./panel.ts";
import { cut, drawSegs, type Seg, styled, wrapSegs } from "./text.ts";
import { theme } from "./theme.ts";

export class Popup {
  readonly node: BoxRenderable;
  private bodyText: TextRenderable;
  private keysText: TextRenderable;
  private _tone: "ok" | "ask" = "ok";
  // Columns for text: the width less the border and the padding.
  private inner: number;
  private title = "";
  private right = "";
  /** Dim text at the right end of the bottom border, such as where a tree's cursor is (`4 of 309`). */
  foot = "";
  /** Body rows (from 0) drawn as a line joined to the border, `├────┤`. They must be empty, with no wrapped row above. */
  rules: number[] = [];
  /** A block in the border's colour in a body row between two rules, such as the active filter: half blocks take it to both lines. `col`
   * counts from the text's first column. */
  joined: { row: number; col: number; width: number } | null = null;
  /** Body rows that scroll, for the thumb on the right border: `row` is the first one. */
  scroll: { row: number; top: number; total: number; visible: number } | null = null;

  constructor(renderer: CliRenderer, o: Omit<BoxOptions, "border"> = {}) {
    this.node = new BoxRenderable(renderer, {
      flexDirection: "column",
      paddingX: 1,
      flexShrink: 0,
      ...o,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.focus,
    });
    this.inner = (typeof o.width === "number" ? o.width : 72) - 4;
    // Text is wrapped here, not by the renderer, so the box's height can be counted from it.
    this.bodyText = new TextRenderable(renderer, { content: "", wrapMode: "none" });
    this.keysText = new TextRenderable(renderer, { content: "", alignSelf: "flex-end", wrapMode: "none" });
    this.node.add(this.bodyText);
    this.node.add(this.keysText);
    this.node.renderAfter = (buf: OptimizedBuffer) => this.paintBorder(buf);
  }

  /** "ask" for a question or confirmation (amber), "ok" otherwise (green). */
  get tone() {
    return this._tone;
  }
  set tone(t: "ok" | "ask") {
    this._tone = t;
    this.node.borderColor = t === "ask" ? theme.waiting : theme.focus;
  }

  /** A new width (the browser is wider than the other popups). */
  resize(width: number) {
    this.node.width = width;
    this.inner = width - 4;
  }

  /** Body lines are Segs; untrusted text in them must already be plain(). Lines are word-wrapped to the box; its
   * height follows the wrapped rows, capped at `maxBody` body rows (the rest is cut). `right`: dim text at the right
   * end of the top border (cut from the left to fit), such as the folder a browser is in. Returns the new height:
   * the node's own `height` is the laid-out one, which lags until the next render. */
  set(title: string, body: Seg[][], keys: Seg[], maxBody = 12, right?: string): number {
    this.title = title;
    this.right = right ?? "";
    const rows = body.flatMap((line) => wrapSegs(line, this.inner)).slice(0, maxBody);
    this.bodyText.content = styled(...rows);
    this.keysText.content = styled(keys);
    // No keys: no key line (a box that only shows something, such as the detail under a pick list).
    this.keysText.visible = keys.length > 0;
    const height = rows.length + (keys.length ? 3 : 2);
    this.node.height = height;
    this.node.requestRender();
    return height;
  }

  get visible() {
    return this.node.visible;
  }
  set visible(v: boolean) {
    this.node.visible = v;
  }

  // ╭─ Title ───────────── ~/dev/app ─╮
  private paintBorder(buf: OptimizedBuffer) {
    const { x, y } = this.node;
    const w = this.node.width;
    if (w < 8) return;
    for (const r of this.rules) if (r + 2 < this.node.height) buf.drawText(`├${"─".repeat(w - 2)}┤`, x, y + 1 + r, this.node.borderColor);
    if (this.joined) {
      const { row, col, width } = this.joined;
      buf.drawText("▄".repeat(width), x + 2 + col, y + row, this.node.borderColor, theme.bg);
      buf.drawText("▀".repeat(width), x + 2 + col, y + row + 2, this.node.borderColor, theme.bg);
    }
    if (this.scroll) {
      const { row, ...s } = this.scroll;
      // Compared by value: the box keeps its own copy.
      const rest = `${this.node.borderColor.toInts()}` === `${theme.border.toInts()}`;
      drawThumb(buf, x + w - 1, { ...s, y: y + 1 + row, height: s.visible }, rest ? theme.focusDim : this.node.borderColor);
    }
    const end = x + w - 2;
    const room = w - 4;
    const title = cut(this.title, Math.max(4, this.right ? Math.floor(room * 0.6) : room - 2));
    const titleEnd = title ? drawSegs(buf, [{ text: ` ${title} `, bold: true }], x + 2, y, end) : x + 2;
    if (this.foot) {
      const f = cut(this.foot, room - 2);
      drawSegs(buf, [{ text: f, fg: theme.dim }], end - Bun.stringWidth(f), y + this.node.height - 1, end);
    }
    if (!this.right) return;
    const r = cutLeft(this.right, Math.max(1, end - titleEnd - 4));
    drawSegs(buf, [{ text: ` ${r} `, fg: theme.dim }], end - Bun.stringWidth(r) - 2, y, end);
  }
}
