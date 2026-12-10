// A scrolling pane of text lines that sticks to the bottom (agent output, command output, notices). No
// scrollbar column: its Panel draws the thumb on the border (docs/tui-theme.md "Scrollbars are the right border").
import { type CliRenderer, ScrollBoxRenderable, type ScrollBoxOptions, TextRenderable } from "@opentui/core";
import type { Scrollable } from "./panel.ts";
import { plain, type Seg, styled } from "./text.ts";

const MAX_LINES = 2000;

export class OutputLog implements Scrollable {
  readonly node: ScrollBoxRenderable;
  private live: TextRenderable | null = null;
  private liveText = "";
  private liveStyle: Omit<Seg, "text"> = {};

  constructor(private renderer: CliRenderer, o: Omit<ScrollBoxOptions, "border"> = {}) {
    this.node = new ScrollBoxRenderable(renderer, {
      flexGrow: 1,
      stickyScroll: true,
      stickyStart: "bottom",
      paddingX: 1,
      ...o,
      verticalScrollbarOptions: { visible: false },
      horizontalScrollbarOptions: { visible: false },
    });
  }

  /** One line (it wraps). Strings are untrusted text; Segs are trusted styling around plain() text. */
  line(...segs: (Seg | string)[]) {
    this.live = null;
    const parts = segs.map((s) => (typeof s === "string" ? { text: plain(s) } : s));
    this.push(new TextRenderable(this.renderer, { content: styled(parts), wrapMode: "word" }));
  }

  /** Appends streamed text to the current live line, starting one if there isn't one. */
  stream(text: string, style: Omit<Seg, "text"> = {}) {
    if (!this.live) {
      this.liveText = "";
      this.liveStyle = style;
      this.live = new TextRenderable(this.renderer, { content: "", wrapMode: "word" });
      this.push(this.live);
    }
    this.liveText += plain(text);
    this.live.content = styled([{ text: this.liveText, ...this.liveStyle }]);
  }

  /** Ends the live line; the next stream() starts a new one. Returns whether there was one. */
  endStream(): boolean {
    const had = this.live !== null;
    this.live = null;
    return had;
  }

  clear() {
    this.live = null;
    for (const k of this.node.getChildren()) {
      this.node.remove(k);
      k.destroyRecursively();
    }
  }

  scrollBy(rows: number) {
    this.node.scrollTop = Math.max(0, this.node.scrollTop + rows);
  }

  scrollInfo() {
    const n = this.node;
    if (!n.visible || n.height < 1) return null;
    return { top: n.scrollTop, total: n.scrollHeight, visible: n.viewport.height, y: n.y, height: n.height };
  }

  private push(t: TextRenderable) {
    this.node.add(t);
    const kids = this.node.getChildren();
    if (kids.length > MAX_LINES) {
      const first = kids[0]!;
      this.node.remove(first);
      first.destroyRecursively();
    }
  }
}
