// The bar at the bottom (docs/tui-theme.md "Layout"): one plain row, no background. Left: a blocking error in
// bold red, then the keys for what's focused, dimmed. Right: toggle badges, then state in brackets.
import { BoxRenderable, type CliRenderer, TextRenderable } from "@opentui/core";
import { type Seg, styled } from "./text.ts";
import { theme } from "./theme.ts";

export class Bar {
  readonly node: BoxRenderable;
  private left: TextRenderable;
  private right: TextRenderable;

  constructor(renderer: CliRenderer) {
    this.node = new BoxRenderable(renderer, { flexDirection: "row", height: 1, flexShrink: 0, paddingX: 1 });
    this.left = new TextRenderable(renderer, { content: "", flexGrow: 1, flexShrink: 1, wrapMode: "none" });
    this.right = new TextRenderable(renderer, { content: "", flexShrink: 0, paddingLeft: 2, wrapMode: "none" });
    this.node.add(this.left);
    this.node.add(this.right);
  }

  set(o: { error?: string; keys: Seg[]; badges?: Seg[]; state?: string[] }) {
    const left: Seg[] = [];
    if (o.error) left.push({ text: o.error, fg: theme.failure, bold: true }, { text: "   " });
    left.push(...o.keys);
    const right: Seg[] = [];
    (o.badges ?? []).forEach((b, i) => {
      if (i > 0) right.push({ text: " " });
      right.push(b);
    });
    if (o.state?.length) right.push({ text: `${right.length ? " " : ""}[ ${o.state.join(" · ")} ]` });
    this.left.content = styled(left);
    this.right.content = styled(right);
  }
}
