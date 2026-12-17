// The sidebar of screens (docs/tui-theme.md "Sidebar"): a narrow rail of icons that takes a column of its own, and the
// same items opened out with their names, drawn over the screen like a popup so nothing under it moves. It's
// open while it has the keys. The screen you're on is a pill in the lime of a toggle that's on.
import { BoxRenderable, type CliRenderer, type OptimizedBuffer } from "@opentui/core";
import type { Icon } from "./icons.ts";
import { drawSegs, pill, type Seg } from "./text.ts";
import { theme } from "./theme.ts";

export type SidebarItem = { name: string; icon?: Icon };

/** The rail's columns: the pill's two ends, the icon and a space. The terminal draws a Nerd Font icon about a cell and a
 * half wide, into that space, but only before a plain space; without one it shrinks to its cell. */
export const RAIL_W = 4;
// Rows from one item to the next.
const PITCH = 2;

export class Sidebar {
  /** The rail: goes in the layout, left of the screen. */
  readonly rail: BoxRenderable;
  /** The open sidebar: goes in the same parent, over everything. */
  readonly drawer: BoxRenderable;
  private active = 0;

  constructor(
    renderer: CliRenderer,
    private items: SidebarItem[],
  ) {
    this.rail = new BoxRenderable(renderer, { width: RAIL_W, flexShrink: 0 });
    this.drawer = new BoxRenderable(renderer, {
      position: "absolute",
      left: 0,
      top: 0,
      // Its last row is level with the panels': the screen's bar is under them.
      bottom: 1,
      // As wide as the longest item: the border, the pill's ends, the icon, a space and the name.
      width: 2 + RAIL_W + Math.max(...items.map((i) => Bun.stringWidth(i.name))),
      zIndex: 30,
      backgroundColor: theme.bg,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.focus,
    });
    this.drawer.visible = false;
    this.rail.renderAfter = (buf: OptimizedBuffer) => this.paint(buf, this.rail, false);
    this.drawer.renderAfter = (buf: OptimizedBuffer) => this.paint(buf, this.drawer, true);
  }

  get open(): boolean {
    return this.drawer.visible;
  }

  set open(v: boolean) {
    this.drawer.visible = v;
  }

  /** Marks the screen you're on. */
  mark(i: number) {
    this.active = i;
    this.rail.requestRender();
  }

  private paint(buf: OptimizedBuffer, node: BoxRenderable, open: boolean) {
    const edge = open ? 1 : 0;
    const x = node.x + edge;
    const end = node.x + node.width - edge;
    this.items.forEach((item, i) => {
      // The same rows in both, so an item doesn't move up or down as it opens.
      const y = node.y + 1 + i * PITCH;
      if (y >= node.y + node.height - 1) return;
      // With no Nerd Font the name's first letter stands for the icon.
      const icon = item.icon?.glyph ?? item.name[0];
      const name = open ? item.name.padEnd(end - x - RAIL_W) : "";
      const row: Seg[] = i === this.active ? pill(`${icon} ${name}`, theme.lime) : [{ text: ` ${icon} `, fg: theme.dim }, { text: `${name} ` }];
      drawSegs(buf, row, x, y, end);
    });
  }
}
