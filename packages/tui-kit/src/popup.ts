// The popup box (docs/tui-theme.md "Popups and prompts"): a left and a right border only, green, or amber for a
// question. Its title is its first row, bold; its keys a dim, right-aligned last row.
import { BoxRenderable, type BoxOptions, type CliRenderer, type OptimizedBuffer, TextRenderable } from "@opentui/core";
import { type Seg, styled } from "./text.ts";
import { theme } from "./theme.ts";

export class Popup {
  readonly node: BoxRenderable;
  private titleText: TextRenderable;
  private bodyText: TextRenderable;
  private keysText: TextRenderable;
  /** "ask" for a question or confirmation (amber), "ok" otherwise (green). */
  tone: "ok" | "ask" = "ok";

  constructor(renderer: CliRenderer, o: Omit<BoxOptions, "border"> = {}) {
    this.node = new BoxRenderable(renderer, { flexDirection: "column", paddingX: 2, flexShrink: 0, ...o });
    this.titleText = new TextRenderable(renderer, { content: "", wrapMode: "word" });
    this.bodyText = new TextRenderable(renderer, { content: "", wrapMode: "word" });
    this.keysText = new TextRenderable(renderer, { content: "", alignSelf: "flex-end", wrapMode: "none" });
    this.node.add(this.titleText);
    this.node.add(this.bodyText);
    this.node.add(this.keysText);
    this.node.renderAfter = (buf: OptimizedBuffer) => {
      const c = this.tone === "ask" ? theme.waiting : theme.focus;
      const { x, y } = this.node;
      for (let r = 0; r < this.node.height; r++) {
        buf.drawText("▕", x, y + r, c);
        buf.drawText("▏", x + this.node.width - 1, y + r, c);
      }
    };
  }

  /** Body lines are Segs; untrusted text in them must already be plain(). Height follows the content,
   * capped at `maxBody` body rows (the rest is cut). */
  set(title: string, body: Seg[][], keys: Seg[], maxBody = 12) {
    this.titleText.content = styled([{ text: title, bold: true }]);
    this.bodyText.content = styled(...body.slice(0, maxBody));
    this.keysText.content = styled(keys);
    this.node.height = Math.min(body.length, maxBody) + 2;
    this.node.requestRender();
  }

  get visible() {
    return this.node.visible;
  }
  set visible(v: boolean) {
    this.node.visible = v;
  }
}
