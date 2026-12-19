// Popups that ask something and resolve with the answer (docs/tui-theme.md "Popups and prompts"): pick lists,
// text fields, confirmations, messages and a busy spinner. One at a time, centred over the screen. While one is
// up the screen's keys are off: route keypresses and pastes through `key()` / `paste()` first.
import type { BoxRenderable, CliRenderer, KeyEvent } from "@opentui/core";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { listDir, repoBranch, tildify } from "./browse.ts";
import { fileIcon, folderIcon, type Icon } from "./icons.ts";
import type { ActionId, Mode } from "./actions.ts";
import { queryWords, wordHits } from "./fuzzy.ts";
import { JUMP_ROWS, keymap, Keys, rowsOf, showKey, strokeOf, unusable } from "./keymap.ts";
import { ticker } from "./list.ts";
import { Popup } from "./popup.ts";
import { cut, dimSeg, keys, marked, pill, plain, type Seg, width as width_, wrapSegs } from "./text.ts";
import { theme } from "./theme.ts";

// What the box under a pick list shows for the item under the cursor.
export type PickDetail = { title: string; rows: Seg[][] };

export type PickItem<T> = {
  label: string;
  // Dim text after the label (a value, a count).
  hint?: string;
  value: T;
  // Marked ` · current` when the cursor isn't on it.
  current?: boolean;
  // The suggested choice: the cursor starts on it (unless another item is current).
  default?: boolean;
};

type Tone = "ok" | "ask";

// An item in a tree. `open`: it has children (l shows them). `pick`: enter resolves with it. `tag`: dim text at the
// row's right edge. `dim`: drawn dim (an item you can't do anything with). `icon`, and `openIcon` while its children
// are shown (icons.ts).
export type TreeItem = { id: string; label: string; tag?: string; open?: boolean; pick?: boolean; dim?: boolean; icon?: Icon; openIcon?: Icon };
export type TreeLevel = { items: TreeItem[]; error?: string | null };
export interface TreeSource {
  // The items under `path` ([] is the top). May be async; each level is asked for once.
  children(path: TreeItem[]): TreeLevel | Promise<TreeLevel>;
  // Where the cursor's item is (its full path), for the top border's right end.
  where(path: TreeItem[]): string;
  // A row for the root itself, above its children (the folder browser's folder you're in).
  self?(root: TreeItem[]): TreeItem | null;
  // The root's parent, for h on a top row to move the root up; null or absent: it can't.
  parent?(root: TreeItem[]): TreeItem[] | null;
  // What an empty level says.
  empty?: string;
  // A filter looks inside closed items too, asking for their levels as it goes: for a small tree (ClickUp's), not a
  // filesystem.
  deepSearch?: boolean;
}
// A key of the caller's own: resolve with a value, go somewhere, or reload (after a change such as showing hidden).
export type TreeKey<R> = {
  key: ActionId;
  label: string | (() => string);
  run: (path: TreeItem[], item: TreeItem | null) => { done: R } | { go: TreeItem[] } | { refresh: true } | null;
};

// What the folder browser resolves with: a folder, or "type a path" from the folder it was in.
export type BrowseResult = { kind: "path"; path: string } | { kind: "type"; dir: string };

// A result in a palette. `at`: the title's letters the search matched. `label` and `time` are dim, at the row's right.
export type PaletteRow = { id: string; title: string; at?: number[]; label?: string; time?: string; detail?: PickDetail };
export interface PaletteSource<R extends PaletteRow> {
  // The filters; the first is on at first.
  filters: string[];
  // The results for what's typed under a filter, best first.
  search(query: string, filter: number): R[];
  // Said at the end of the list: still loading, or what failed.
  note?(): Seg | null;
}
// An open palette. `refresh` searches again, when the source has more.
export type Palette<R> = { picked: Promise<R | null>; refresh: () => void };

// Pads or cuts a row of segments to exactly `w` columns.
function fit(row: Seg[], w: number): Seg[] {
  const out: Seg[] = [];
  let used = 0;
  for (const s of row) {
    if (used >= w) break;
    const text = cut(s.text, w - used);
    out.push({ ...s, text });
    used += Bun.stringWidth(text);
  }
  if (used < w) out.push({ text: " ".repeat(w - used) });
  return out;
}
/** A key in the help. `id`: the action it does, whose keys are looked up; without one, `keys` always do it. */
export type HelpRow = { id: ActionId; name: string; fixed?: readonly string[] } | { keys: string[]; name: string };
export type HelpSection = { name: string; rows: HelpRow[] };

// `mode`: whose keys work, for `key` to be given the action. It gives every press; `id` is null when it's no action.
type Handler = { mode?: () => Mode; key: (k: KeyEvent, id: ActionId | null) => void; paste?: (text: string) => void; draw: () => void };

const SPIN = ["|", "/", "-", "\\"];
const ROWS = 12;

const lessWord = (s: string) => s.replace(/\S*\s*$/, "");
const isEnter = (k: KeyEvent) => k.name === "return" || k.name === "enter";
const printable = (k: KeyEvent) => !k.ctrl && !k.meta && k.sequence.length === 1 && k.sequence >= " " && k.sequence !== "\x7f";

export class Modals {
  private popup: Popup;
  // A box of its own under the popup, for the detail of a pick list's row.
  private below: Popup;
  private active: Handler | null = null;
  private offTick: (() => void) | null = null;
  // Flows (a run of popups, such as onboarding) under way: keys stay off the screen between their popups too.
  private flows = 0;
  // The open popup's width: `width`, or wider for the folder browser.
  private boxWidth: number;
  // What the popup last showed, and, inside `docked`, that content held in place while the flow's popups go in the box
  // under it.
  private last: { title: string; body: Seg[][]; right?: string } | null = null;
  private held: { title: string; body: Seg[][]; right?: string } | null = null;
  private keys = new Keys((id) => {
    if (this.active && this.pressed) this.active.key(this.pressed, id);
  });
  private pressed: KeyEvent | null = null;

  constructor(
    private renderer: CliRenderer,
    private parent: BoxRenderable,
    readonly width = 72,
  ) {
    this.boxWidth = width;
    this.popup = new Popup(renderer, { position: "absolute", width, zIndex: 20, backgroundColor: theme.bg });
    this.popup.visible = false;
    parent.add(this.popup.node);
    this.below = new Popup(renderer, { position: "absolute", width, zIndex: 20, backgroundColor: theme.bg });
    this.below.node.borderColor = theme.border;
    this.below.visible = false;
    parent.add(this.below.node);
    renderer.on("resize", () => this.active?.draw());
  }

  get open(): boolean {
    return this.active !== null || this.flows > 0;
  }

  /** Runs a flow of popups; until it ends, `open` stays true so the screen's keys stay off. */
  async run<T>(flow: () => Promise<T>): Promise<T> {
    this.flows++;
    try {
      return await flow();
    } finally {
      this.flows--;
    }
  }

  /**
   * Runs a flow in the box under the popup that just closed (a pick list's detail box): that popup stays as it was,
   * unfocused, and each popup the flow opens is drawn in the box under it, focused, so a list's row is edited where its
   * detail was shown. The folder browser is too wide for it; open it before or after.
   */
  async docked<T>(flow: () => Promise<T>): Promise<T> {
    if (!this.last) return this.run(flow);
    this.held = this.last;
    try {
      return await this.run(flow);
    } finally {
      this.held = null;
      this.popup.visible = false;
      this.below.visible = false;
      this.below.node.borderColor = theme.border;
      this.renderer.requestRender();
    }
  }

  // The cursor's new row in a list of `length` rows, or null when the action doesn't move it.
  private jumpTo(id: ActionId | null, cursor: number, length: number): number | null {
    const d = rowsOf(id);
    return d === null ? null : Math.max(0, Math.min(length - 1, cursor + d));
  }

  /** Give a keypress to the open popup. True when a popup or a flow is open (the screen should ignore the key). */
  key(k: KeyEvent): boolean {
    if (!this.active) return this.flows > 0;
    const mode = this.active.mode?.();
    const id = mode ? this.keys.press(mode, k) : null;
    this.pressed = k;
    if (id !== "waiting") this.active.key(k, id);
    return true;
  }

  paste(text: string): boolean {
    if (!this.active) return false;
    this.active.paste?.(text);
    return true;
  }

  private show(h: Handler, tone: Tone): void {
    this.active = h;
    if (this.held) {
      // The held popup is drawn unfocused; the box under it is the one in use.
      this.popup.node.borderColor = theme.border;
      this.below.tone = tone;
      this.below.visible = true;
    } else this.popup.tone = tone;
    this.popup.visible = true;
    h.draw();
  }

  private close(): void {
    this.active = null;
    this.keys.forget();
    this.offTick?.();
    this.offTick = null;
    this.below.visible = false;
    if (this.held) {
      this.renderer.requestRender();
      return;
    }
    this.popup.visible = false;
    if (this.boxWidth !== this.width) {
      this.boxWidth = this.width;
      this.popup.resize(this.width);
    }
    this.renderer.requestRender();
  }

  private paint(title: string, body: Seg[][], keyLine: Seg[], right?: string, detail?: PickDetail | null): void {
    if (this.held) return this.paintDocked(title, body, keyLine, right);
    this.last = { title, body, right };
    // As tall as the screen allows (lists scroll within ROWS themselves).
    const height = this.popup.set(title, body, keyLine, Math.max(4, this.renderer.height - 4), right);
    let below = 0;
    if (detail) {
      this.below.resize(this.boxWidth);
      this.below.node.borderColor = theme.border;
      below = this.below.set(detail.title, detail.rows, [], Math.max(1, this.renderer.height - height - 4));
    }
    this.below.visible = !!detail;
    this.place(height, below);
  }

  // Inside `docked`: the held popup on top, without its keys, and this popup in the box under it.
  private paintDocked(title: string, body: Seg[][], keyLine: Seg[], right?: string): void {
    const held = this.held!;
    const height = this.popup.set(held.title, held.body, [], Math.max(4, this.renderer.height - 8), held.right);
    this.below.resize(this.boxWidth);
    const below = this.below.set(title, body, keyLine, Math.max(1, this.renderer.height - height - 4), right);
    this.place(height, below);
  }

  // The columns the popup has: the terminal's, less what's left of its parent (the sidebar's rail).
  private get columns(): number {
    return this.renderer.width - this.parent.x;
  }

  private place(height: number, below: number): void {
    const left = Math.max(0, Math.floor((this.columns - this.boxWidth) / 2));
    // Placed by its own height (a third of the way down, as every popup), so it stays put while the detail box under
    // it changes height from row to row; moved up only when that box wouldn't fit below.
    const top = Math.max(0, Math.min(Math.floor((this.renderer.height - height) / 3), this.renderer.height - height - below));
    Object.assign(this.popup.node, { left, top });
    Object.assign(this.below.node, { left, top: top + height });
  }

  /** A pick list. Resolves with the picked value, or null on esc. `/` filters by label, unless `filter` is false.
   * `detail`: a bordered box under the list with more about the row under the cursor. */
  pick<T>(
    title: string,
    items: PickItem<T>[],
    // `start`: the row the cursor starts on (else the current one, else the default).
    o: { note?: Seg[][]; tone?: Tone; cancel?: string; start?: number; filter?: boolean; enter?: string; detail?: (item: PickItem<T>) => PickDetail | null } = {},
  ): Promise<T | null> {
    return new Promise((resolve) => {
      let filter: string | null = null;
      let cursor = o.start ?? Math.max(0, items.findIndex((i) => i.current || i.default));
      let offset = 0;
      const shown = () => {
        if (!filter) return items;
        const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
        return items.filter((i) => words.every((w) => i.label.toLowerCase().includes(w)));
      };
      const accent = o.tone === "ask" ? theme.waiting : theme.focus;
      const labelW = Math.min(36, Math.max(...items.map((i) => Bun.stringWidth(i.label)), 4));
      const draw = () => {
        const list = shown();
        cursor = Math.min(cursor, Math.max(0, list.length - 1));
        if (cursor < offset) offset = cursor;
        if (cursor >= offset + ROWS) offset = cursor - ROWS + 1;
        const body: Seg[][] = [...(o.note ?? [])];
        if (o.note?.length) body.push([]);
        if (filter !== null) body.push([{ text: `/${plain(filter)}`, bold: true }, dimSeg(`  ${list.length} of ${items.length}`)]);
        if (!list.length) body.push([dimSeg("  nothing matches")]);
        list.slice(offset, offset + ROWS).forEach((item, n) => {
          const on = offset + n === cursor;
          const label = cut(plain(item.label), labelW).padEnd(labelW);
          const row: Seg[] = on ? [{ text: `▶ ${label}`, fg: accent, bold: true }] : [{ text: `  ${label}` }];
          if (item.hint) row.push(dimSeg(`  ${cut(plain(item.hint), this.width - labelW - 12)}`));
          if (item.current && !on) row.push(dimSeg(" · current"));
          body.push(row);
        });
        if (list.length > ROWS) body.push([dimSeg(`  ${offset + 1}–${Math.min(offset + ROWS, list.length)} of ${list.length}`)]);
        const here = list[cursor];
        this.paint(
          title,
          body,
          filter !== null
            ? keys(["type", "filter"], [keymap.pair("typing.next", "typing.prev"), "move"], ["enter", "pick"], ["esc", "clear"])
            : o.filter === false
              ? keys([keymap.pair("move.down", "move.up"), "move"], ["enter", o.enter ?? "pick"], ["esc", o.cancel ?? "back"])
              : keys([keymap.pair("move.down", "move.up"), "move"], [keymap.hint("popup.filter"), "filter"], ["enter", o.enter ?? "pick"], ["esc", o.cancel ?? "back"]),
          undefined,
          here && o.detail ? o.detail(here) : null,
        );
      };
      const done = (v: T | null) => {
        this.close();
        resolve(v);
      };
      this.show(
        {
          draw,
          mode: () => (filter === null ? "popup" : "typing"),
          key: (k, id) => {
            const list = shown();
            if (isEnter(k)) return list[cursor] ? done(list[cursor]!.value) : undefined;
            const jumped = this.jumpTo(id, cursor, list.length);
            if (jumped !== null) cursor = jumped;
            else if (k.name === "escape") {
              if (filter !== null) filter = null;
              else return done(null);
            } else if (id === "popup.filter" && o.filter !== false) filter = "";
            else if (filter !== null && id === "typing.delete-word") filter = lessWord(filter);
            else if (filter !== null && k.name === "backspace") filter = filter.slice(0, -1);
            else if (filter !== null && printable(k)) {
              filter += k.sequence;
              cursor = 0;
            } else return;
            draw();
          },
          paste: (text) => {
            if (filter === null) return;
            filter += text.replace(/\s+/g, " ");
            draw();
          },
        },
        o.tone ?? "ok",
      );
    });
  }

  /**
   * A tree like lazygit's file tree, in one column: each item on its own row, indented under its parent, `▼`/`▶`
   * before an item with children (shown or hidden), then its icon, its name, and its tag dim at the right edge. The
   * cursor row has the quiet background. j/k move (and the list jumps), l opens an item (or steps into it once open),
   * h closes it (or steps out to its parent; on a top row, `source.parent` can move the tree's root up), enter picks
   * an item (or opens / closes one that can't be picked), / filters what's shown. Where the cursor is shows at the
   * right end of the top border, its row number at the right end of the bottom one. `keys` adds keys of its own.
   * Children may load asynchronously ("loading…" until they come). Null on esc.
   */
  tree<R>(
    title: string,
    source: TreeSource,
    o: { root?: TreeItem[]; expand?: TreeItem[][]; pick: (path: TreeItem[], item: TreeItem) => R; keys?: TreeKey<R>[] },
  ): Promise<R | null> {
    return new Promise((done_) => {
      // The path whose children are the top rows; with `source.self`, its own row comes first, children under it.
      let root: TreeItem[] = o.root ?? [];
      const keyOf = (p: TreeItem[]) => p.map((i) => i.id).join("\0");
      const expanded = new Set((o.expand ?? []).map(keyOf));
      let filter: string | null = null;
      // Whether keys go to the filter (after /), or move in the list (a filter can stay while you do).
      let typing = false;
      let offset = 0;
      // The cursor, as the key of its row (so it stays on its item while levels load and rows come and go).
      let cursorKey: string | null = null;
      const cache = new Map<string, TreeLevel | "loading">();
      let handler: Handler | null = null;
      const level = (p: TreeItem[]): TreeLevel | "loading" => {
        const key = keyOf(p);
        const hit = cache.get(key);
        if (hit) return hit;
        let got: TreeLevel | Promise<TreeLevel>;
        try {
          got = source.children(p);
        } catch (err) {
          got = { items: [], error: err instanceof Error ? err.message : String(err) };
        }
        if (!(got instanceof Promise)) {
          cache.set(key, got);
          return got;
        }
        cache.set(key, "loading");
        got
          .catch((err: unknown): TreeLevel => ({ items: [], error: err instanceof Error ? err.message : String(err) }))
          .then((v) => {
            cache.set(key, v);
            if (this.active === handler) draw();
          });
        return "loading";
      };

      // A row: an item (`path` is its parent's path), or a dim note under an open item (loading, empty, an error).
      type Row = { key: string; depth: number; path: TreeItem[]; item: TreeItem } | { key: string; depth: number; note: string; error?: boolean };
      const isItem = (r: Row): r is Extract<Row, { item: TreeItem }> => "item" in r;
      const allRows = (): Row[] => {
        const out: Row[] = [];
        const deep = !!source.deepSearch && !!filter?.trim();
        const walk = (p: TreeItem[], depth: number) => {
          const l = level(p);
          if (l === "loading") return out.push({ key: `${keyOf(p)}\0…`, depth, note: "loading…" });
          if (l.error) out.push({ key: `${keyOf(p)}\0!`, depth, note: l.error, error: true });
          else if (!l.items.length) out.push({ key: `${keyOf(p)}\0∅`, depth, note: source.empty ?? "nothing in here" });
          for (const it of l.items) {
            const full = [...p, it];
            out.push({ key: keyOf(full), depth, path: p, item: it });
            if (it.open && (deep || expanded.has(keyOf(full)))) walk(full, depth + 1);
          }
        };
        const self = source.self?.(root);
        if (self) {
          out.push({ key: keyOf(root), depth: 0, path: root, item: self });
          walk(root, 1);
        } else walk(root, 0);
        return out;
      };
      // With a filter: the items whose name matches, the rows above them they sit in, and the root's own row.
      const rows = (): Row[] => {
        const all = allRows();
        const words = (filter ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length) return all;
        const keep = new Set<string>();
        for (const r of all) {
          if (!isItem(r) || !words.every((w) => r.item.label.toLowerCase().includes(w))) continue;
          keep.add(r.key);
          for (let n = 1; n < r.path.length + 1; n++) keep.add(keyOf([...r.path.slice(0, n)]));
        }
        if (source.self) keep.add(keyOf(root));
        return all.filter((r) => keep.has(r.key));
      };
      const cursorIn = (list: Row[]) => {
        const at = cursorKey === null ? -1 : list.findIndex((r) => r.key === cursorKey);
        if (at >= 0) return at;
        // Where the cursor was isn't shown: the first item the filter matches, else the first that can be picked, else
        // the first item.
        const words = (filter ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        const match = words.length ? list.findIndex((r) => isItem(r) && words.every((w) => r.item.label.toLowerCase().includes(w))) : -1;
        if (match >= 0) return match;
        const first = list.findIndex((r) => isItem(r) && r.item.pick && !(source.self && r.key === keyOf(root)));
        return Math.max(0, first >= 0 ? first : list.findIndex(isItem));
      };

      const draw = () => {
        const width = Math.max(60, Math.min(this.columns - 4, 110));
        this.boxWidth = width;
        this.popup.resize(width);
        const inner = width - 4;
        const height = Math.max(5, Math.min(40, this.renderer.height - 6 - (filter !== null ? 1 : 0)));
        const list = rows();
        const cursor = cursorIn(list);
        if (list[cursor]) cursorKey = list[cursor]!.key;
        if (cursor < offset) offset = cursor;
        if (cursor >= offset + height) offset = cursor - height + 1;
        offset = Math.max(0, Math.min(offset, Math.max(0, list.length - height)));

        const body: Seg[][] = [];
        if (filter !== null) {
          const n = list.filter(isItem).length;
          // A deep search still waiting for levels: more may turn up.
          const more = source.deepSearch && filter.trim() && [...cache.values()].includes("loading") ? " · searching…" : "";
          body.push([{ text: `/${plain(filter)}`, bold: typing, fg: typing ? undefined : theme.dim }, ...(typing ? [{ text: "▏", fg: theme.focus }] : []), dimSeg(`  ${n} shown${more}`)]);
        }
        for (const [n, r] of list.slice(offset, offset + height).entries()) {
          const on = offset + n === cursor;
          const indent = "  ".repeat(r.depth);
          let segs: Seg[];
          if (!isItem(r)) segs = [{ text: `${indent}  ${plain(r.note)}`, fg: r.error ? theme.failure : theme.dim }];
          else {
            const it = r.item;
            const open = !!it.open && (expanded.has(r.key) || (!!source.self && r.key === keyOf(root)) || (!!source.deepSearch && !!filter?.trim()));
            const icon = open ? (it.openIcon ?? it.icon) : it.icon;
            segs = [
              { text: indent },
              it.open ? { text: open ? "▼ " : "▶ ", fg: theme.dim } : { text: "  " },
              ...(icon ? [{ text: `${icon.glyph} `, fg: icon.fg }] : []),
              { text: plain(it.label), fg: it.dim && !on ? theme.dim : undefined, bold: on },
            ];
            if (it.tag) {
              const used = width_(segs);
              const t = cut(plain(it.tag), Math.max(0, inner - used - 3));
              if (t) segs.push({ text: " ".repeat(Math.max(1, inner - used - Bun.stringWidth(t))) }, dimSeg(t));
            }
          }
          const row = fit(segs, inner);
          body.push(on ? row.map((s) => ({ ...s, bg: theme.quiet })) : row);
        }
        const here = list[cursor];
        const items = list.filter(isItem);
        this.popup.foot = here && isItem(here) ? `${items.indexOf(here) + 1} of ${items.length}` : "";
        const extra = (o.keys ?? []).map((k): [string, string] => [keymap.hint(k.key), typeof k.label === "function" ? k.label() : k.label]);
        this.paint(
          title,
          body,
          typing
            ? keys(["type", "filter"], [keymap.pair("typing.next", "typing.prev"), "move"], ["enter", "pick"], ["esc", "to the list"])
            : keys([keymap.pair("move.down", "move.up"), "move"], [keymap.pair("picker.open", "picker.close"), "open/close"], ["enter", "pick"], [keymap.hint("picker.filter"), "filter"], ...extra, filter ? ["esc", "clear filter"] : ["esc", "back"]),
          source.where(here && isItem(here) ? (here.item.id === "." ? root : [...here.path, here.item]) : root),
        );
      };
      const done = (v: R | null) => {
        this.popup.foot = "";
        this.close();
        done_(v);
      };
      const moveTo = (list: Row[], i: number) => {
        const r = list[Math.max(0, Math.min(list.length - 1, i))];
        if (r) cursorKey = r.key;
      };
      // Open / close the item under the cursor (the root's own row stays open).
      const toggle = (r: Row | undefined, want?: boolean) => {
        if (!r || !isItem(r) || !r.item.open || (source.self && r.key === keyOf(root))) return false;
        const now = expanded.has(r.key);
        if (want !== undefined && want === now) return false;
        if (now) expanded.delete(r.key);
        else expanded.add(r.key);
        return true;
      };
      const reroot = (to: TreeItem[], focus?: string) => {
        // Open the way down to where the root was, so it's still in view under the new root.
        for (let n = to.length + 1; n <= root.length; n++) expanded.add(keyOf(root.slice(0, n)));
        root = to;
        offset = 0;
        cursorKey = focus ?? keyOf(root);
      };
      handler = {
        draw,
        mode: () => (typing ? "typing" : "picker"),
        key: (k, id) => {
          const list = rows();
          const cursor = cursorIn(list);
          const here = list[cursor];
          const jumped = this.jumpTo(id, cursor, list.length);
          if (isEnter(k)) {
            if (here && isItem(here) && here.item.pick) return done(o.pick(here.path, here.item));
            if (!toggle(here)) return;
          } else if (jumped !== null) moveTo(list, jumped);
          else if (k.name === "escape") {
            // In the filter: back to the list (the filter stays). In the list: clear the filter, else go back.
            if (typing) {
              typing = false;
              if (!filter) filter = null;
            } else if (filter) filter = null;
            else return done(null);
          } else if (id === "picker.open" || (typing && k.name === "right")) {
            // Open it; once open, step onto its first child.
            if (!toggle(here, true)) {
              if (!here || !isItem(here) || !here.item.open) return;
              moveTo(list, cursor + 1);
            }
          } else if (id === "picker.close" || (typing && k.name === "left")) {
            // Close it; once closed, step out to its parent; on a top row, move the root up (where the source can).
            if (!toggle(here, false)) {
              if (!here) return;
              const onRoot = !!source.self && here.key === keyOf(root);
              const parentKey = isItem(here) ? keyOf(here.path) : null;
              const parentRow = onRoot ? undefined : list.find((r) => r.key === parentKey && isItem(r));
              if (parentRow) cursorKey = parentRow.key;
              else {
                const up = source.parent?.(root);
                if (!up) return;
                reroot(up, keyOf(root));
              }
            }
          } else if (typing) {
            if (id === "typing.delete-word") filter = lessWord(filter ?? "");
            else if (k.name === "backspace") filter = (filter ?? "").slice(0, -1);
            else if (printable(k)) filter = (filter ?? "") + k.sequence;
            else return;
            cursorKey = null;
          } else if (id === "picker.filter") {
            typing = true;
            filter ??= "";
          } else {
            const extra = o.keys?.find((x) => x.key === id);
            if (!extra) return;
            const item = here && isItem(here) ? here.item : null;
            const act = extra.run(here && isItem(here) ? here.path : root, item);
            if (!act) return;
            if ("done" in act) return done(act.done);
            if ("go" in act) reroot(act.go);
            if ("refresh" in act) cache.clear();
          }
          draw();
        },
        paste: (text) => {
          if (!typing) return;
          filter = (filter ?? "") + text.replace(/\s+/g, " ");
          cursorKey = null;
          draw();
        },
      };
      this.show(handler, "ok");
    });
  }

  /**
   * A folder browser on `tree`: the folder you're in as the top row (enter on it picks it), its folders under it
   * (repos tagged `git · <branch>`) and its files dim, with icons. h on the top row moves up to its parent.
   * . shows dot entries, ~ goes home, and t (with `allowType`) resolves with "type a path" so a caller can ask for
   * one that doesn't exist yet.
   */
  browse(title: string, o: { start: string; allowType?: boolean; home?: string }): Promise<BrowseResult | null> {
    const home = o.home ?? homedir();
    let hidden = false;
    const abs = (p: TreeItem[]) => `/${p.map((i) => i.id).join("/")}`;
    const dirNode = (name: string, at: string, repo = false): TreeItem => ({
      id: name,
      label: name,
      tag: repo ? `git · ${repoBranch(join(at, name)) ?? "unknown branch"}` : undefined,
      open: true,
      pick: true,
      icon: folderIcon(false),
      openIcon: folderIcon(true),
    });
    const pathOf = (dir: string) => resolve(dir).split("/").filter(Boolean).map((n): TreeItem => ({ id: n, label: n, open: true, pick: true }));
    const source: TreeSource = {
      children: (p) => {
        const at = abs(p);
        const { entries, error } = listDir(at, { hidden });
        return {
          items: entries.map((e) => (e.dir ? dirNode(e.name, at, e.repo) : { id: e.name, label: e.name, dim: true, icon: fileIcon(e.name) })),
          error,
        };
      },
      self: (p) => ({
        id: ".",
        label: tildify(abs(p), home),
        tag: existsSync(join(abs(p), ".git")) ? `git · ${repoBranch(abs(p)) ?? "unknown branch"}` : undefined,
        open: true,
        pick: true,
        icon: folderIcon(true),
      }),
      parent: (p) => (p.length ? p.slice(0, -1) : null),
      empty: "empty folder",
      where: (p) => tildify(abs(p), home),
    };
    const keys: TreeKey<BrowseResult>[] = [
      {
        key: "picker.dotfiles",
        label: () => (hidden ? "hide dotfiles" : "dotfiles"),
        run: () => {
          hidden = !hidden;
          return { refresh: true };
        },
      },
      { key: "picker.home", label: "home", run: () => ({ go: pathOf(home) }) },
    ];
    // From the folder under the cursor (or the one it's in).
    if (o.allowType)
      keys.push({ key: "picker.type", label: "type", run: (p, it) => ({ done: { kind: "type", dir: it?.open && it.id !== "." ? join(abs(p), it.id) : abs(p) } }) });
    return this.tree<BrowseResult>(title, source, {
      root: pathOf(o.start),
      pick: (p, it) => ({ kind: "path", path: it.id === "." ? abs(p) : join(abs(p), it.id) }),
      keys,
    });
  }

  /**
   * A command palette: a search box, the filters in a row under it, and the results, with the detail of the one under
   * the cursor in the box below. The search box always has the keys: ctrl+n/p move in the results, ←/→ (or shift+tab,
   * tab) switch the filter, ctrl+d/u scroll the detail, which starts at the first match. Both boxes keep their height while you type. `browse`: ctrl+o on a result.
   */
  palette<R extends PaletteRow>(title: string, source: PaletteSource<R>, o: { right?: string; placeholder?: string; browse?: (row: R) => void } = {}): Palette<R> {
    let refresh = () => {};
    const picked = new Promise<R | null>((resolve) => {
      let query = "";
      let filter = 0;
      let rows = source.search(query, filter);
      let cursor = 0;
      let offset = 0;
      // The detail's first row in view, and what for: another result or search starts over.
      let top = 0;
      let topOf = "";
      const DETAIL = 5;
      const draw = () => {
        const width = Math.max(40, Math.min(this.columns - 2, 100));
        this.boxWidth = width;
        this.popup.resize(width);
        const inner = width - 4;
        // Around the list: the borders, the search box, the filters between two lines, the keys. The detail box goes when the
        // terminal is short.
        const detail = this.renderer.height >= 22;
        const height = Math.max(3, Math.min(12, this.renderer.height - 8 - (detail ? DETAIL + 2 : 0)));
        // The last row says what's going on, when something is.
        const note = source.note?.() ?? null;
        const shown = note ? height - 1 : height;
        if (cursor < offset) offset = cursor;
        if (cursor >= offset + shown) offset = cursor - shown + 1;

        const typed = Bun.stringWidth(query) > inner - 4 ? `…${query.slice(-(inner - 5))}` : query;
        const body: Seg[][] = [
          query ? [{ text: "› " }, { text: plain(typed), bold: true }, { text: "▏", fg: theme.focus }] : [{ text: "› " }, { text: "▏", fg: theme.focus }, dimSeg(o.placeholder ?? "")],
        ];
        body.push([]);
        // The filters from the first one on, or from further when the active one wouldn't fit.
        const names = source.filters.map((f, i): Seg => (i === filter ? { text: ` ${f} `, fg: theme.black, bg: theme.focus, bold: true } : dimSeg(` ${f} `)));
        let first = 0;
        while (first < filter && width_(names.slice(first, filter + 1)) > inner) first++;
        body.push(fit(names.slice(first), inner), []);
        this.popup.rules = [1, 3];
        this.popup.joined = { row: 2, col: width_(names.slice(first, filter)), width: width_([names[filter]!]) };
        this.popup.scroll = { row: 4, top: offset, total: rows.length, visible: shown };
        for (let n = 0; n < shown; n++) {
          const r = rows[offset + n];
          if (!r) {
            body.push(n === 0 && !note ? [dimSeg(" nothing matches")] : []);
            continue;
          }
          const right = `${cut(plain(r.label ?? ""), Math.floor(inner / 3))}${r.time === undefined ? "" : r.time.padStart(5)}`;
          const room = inner - Bun.stringWidth(right) - 3;
          const name = plain(r.title).replace(/[\n\t]/g, " ");
          const row = [{ text: " " }, ...fit(marked(cut(name, room), r.at ?? []), room), { text: "  " }, dimSeg(right)];
          body.push(offset + n === cursor ? row.map((s) => ({ ...s, bg: s.bg ?? theme.quiet })) : row);
        }
        if (note) body.push(fit([{ text: " " }, note], inner));
        this.popup.foot = rows.length ? `${cursor + 1} of ${rows.length}` : "";
        const here = rows[cursor];
        // The same height whatever the result has to say.
        const lines = here?.detail?.rows.flatMap((l) => wrapSegs(l, inner)) ?? [];
        if (topOf !== `${here?.id}\n${query}`) {
          topOf = `${here?.id}\n${query}`;
          // Where the first match is, when that's further down, with the row before it.
          const match = lines.findIndex((l) => l.some((s) => s.bg === theme.yellow));
          top = match >= DETAIL ? match - 1 : 0;
        }
        top = Math.max(0, Math.min(top, lines.length - DETAIL));
        this.below.scroll = { row: 0, top, total: lines.length, visible: DETAIL };
        const said = lines.slice(top, top + DETAIL);
        while (said.length < DETAIL) said.push([]);
        this.paint(
          title,
          body,
          inner >= 90
            ? keys([keymap.pair("typing.next", "typing.prev"), "move"], ["←/→", "filter"], [keymap.pair("search.scroll-down", "search.scroll-up"), "scroll"], ["enter", "open"], [keymap.hint("search.browser"), "in browser"], ["esc", "close"])
            : keys([keymap.pair("typing.next", "typing.prev"), "move"], ["←/→", "filter"], ["enter", "open"]),
          o.right,
          detail ? { title: plain(here?.detail?.title ?? ""), rows: said } : null,
        );
      };
      const search = () => {
        rows = source.search(query, filter);
        cursor = 0;
        offset = 0;
        draw();
      };
      const move = (d: number) => {
        cursor = Math.max(0, Math.min(rows.length - 1, cursor + d));
        draw();
      };
      const turn = (d: number) => {
        filter = (filter + d + source.filters.length) % source.filters.length;
        search();
      };
      const handler: Handler = {
        draw,
        mode: () => "search",
        key: (k, id) => {
          const rowsBy = rowsOf(id);
          if (isEnter(k)) {
            if (rows[cursor]) done(rows[cursor]!);
          } else if (k.name === "escape") done(null);
          else if (k.name === "tab") turn(k.shift ? -1 : 1);
          else if (k.name === "right") turn(1);
          else if (k.name === "left") turn(-1);
          else if (rowsBy !== null) move(rowsBy);
          else if (id === "search.scroll-down" || id === "search.scroll-up") {
            top += id === "search.scroll-down" ? JUMP_ROWS : -JUMP_ROWS;
            draw();
          } else if (id === "search.browser") {
            if (rows[cursor]) o.browse?.(rows[cursor]!);
          } else if (id === "typing.delete-word") {
            query = lessWord(query);
            search();
          } else if (k.name === "backspace") {
            query = [...query].slice(0, -1).join("");
            search();
          } else if (printable(k)) {
            query += k.sequence;
            search();
          }
        },
        paste: (text) => {
          query += text.replace(/\s+/g, " ");
          search();
        },
      };
      const done = (r: R | null) => {
        this.popup.foot = "";
        this.popup.rules = [];
        this.popup.joined = null;
        this.popup.scroll = null;
        this.below.scroll = null;
        this.close();
        resolve(r);
      };
      refresh = () => {
        if (this.active !== handler) return;
        // The cursor stays on its result once it has been moved; at the top it stays at the top.
        const keep = cursor > 0 ? rows[cursor]?.id : undefined;
        rows = source.search(query, filter);
        cursor = Math.max(0, keep === undefined ? 0 : rows.findIndex((r) => r.id === keep));
        draw();
      };
      this.show(handler, "ok");
    });
    return { picked, refresh: () => refresh() };
  }

  /**
   * The keys, in sections: each its name, then a row per action with its keys (the ones that can't be changed dim).
   * j/k move, `/` searches as in the tree (esc keeps what's typed, a second esc clears it). Resolves with the action
   * enter was pressed on, or null. The box keeps its height while you search.
   */
  help(title: string, sections: HelpSection[]): Promise<ActionId | null> {
    return new Promise((resolve) => {
      let filter: string | null = null;
      let typing = false;
      let cursor = 0;
      let offset = 0;
      const keysOf = (r: HelpRow) => ("id" in r ? { own: keymap.keysOf(r.id).map(showKey), fixed: r.fixed ?? [] } : { own: [], fixed: r.keys });
      const all = sections.flatMap((s) =>
        s.rows.map((r) => {
          const { own, fixed } = keysOf(r);
          const shown = [...own, ...fixed];
          return { section: s.name, id: "id" in r ? r.id : null, name: r.name, own: own.length, keys: shown, width: Bun.stringWidth(shown.join("  ")) };
        }),
      );
      const keysW = Math.max(6, ...all.map((r) => r.width));
      const words = () => queryWords(filter ?? "");
      const found = () => all.filter((r) => words().every((w) => [r.section, r.name, ...r.keys].join(" ").toLowerCase().includes(w)));
      const draw = () => {
        const list = found();
        const w = words();
        cursor = Math.max(0, Math.min(cursor, list.length - 1));
        // Each section's name over its rows, with a gap before the next.
        const lines: Seg[][] = [];
        let at = 0;
        list.forEach((r, n) => {
          if (r.section !== list[n - 1]?.section) {
            if (n) lines.push([]);
            lines.push([{ text: r.section, fg: theme.focus, bold: true }]);
          }
          if (n === cursor) at = lines.length;
          const cells = r.keys.length ? r.keys.flatMap((k, i): Seg[] => [...(i ? [{ text: "  " }] : []), ...marked(k, wordHits(w, k), i < r.own ? {} : { fg: theme.dim })]) : [dimSeg("no key")];
          const row = fit([{ text: " " }, ...fit(cells, keysW), { text: "  " }, ...marked(r.name, wordHits(w, r.name))], this.width - 4);
          lines.push(n === cursor ? row.map((s) => ({ ...s, bg: s.bg ?? theme.quiet })) : row);
        });
        const gaps = sections.filter((s) => s.rows.length).length * 2 - 1;
        const height = Math.max(3, Math.min(all.length + gaps, this.renderer.height - 8));
        const visible = filter === null ? height : height - 1;
        // The first row of a section brings its name into view.
        const from = cursor === 0 || list[cursor]?.section !== list[cursor - 1]?.section ? at - 1 : at;
        if (from < offset) offset = Math.max(0, from);
        if (at >= offset + visible) offset = at - visible + 1;
        offset = Math.max(0, Math.min(offset, lines.length - visible));
        const body: Seg[][] = [];
        if (filter !== null)
          body.push([
            typing ? { text: `/${plain(filter)}`, bold: true } : dimSeg(`/${plain(filter)}`),
            ...(typing ? [{ text: "▏", fg: theme.focus }] : []),
            dimSeg(`  ${list.length} shown`),
          ]);
        this.popup.scroll = { row: body.length, top: offset, total: lines.length, visible };
        if (!list.length) lines.push([dimSeg("nothing matches")]);
        for (let n = 0; n < visible; n++) body.push(lines[offset + n] ?? []);
        this.popup.foot = list.length ? `${cursor + 1} of ${list.length}` : "";
        this.paint(
          title,
          body,
          typing
            ? keys(["type", "search"], [keymap.pair("typing.next", "typing.prev"), "move"], ["enter", "run"], ["esc", "to the list"])
            : keys([keymap.pair("move.down", "move.up"), "move"], [keymap.hint("popup.filter"), "search"], ["enter", "run"], ["esc", filter ? "clear search" : "close"]),
        );
      };
      const done = (id: ActionId | null) => {
        this.popup.foot = "";
        this.popup.scroll = null;
        this.close();
        resolve(id);
      };
      const search = (text: string) => {
        filter = text;
        cursor = 0;
        offset = 0;
      };
      this.show(
        {
          draw,
          mode: () => (typing ? "typing" : "popup"),
          key: (k, id) => {
            const list = found();
            const jumped = this.jumpTo(id, cursor, list.length);
            if (isEnter(k)) {
              if (list[cursor]) done(list[cursor]!.id);
              return;
            }
            if (jumped !== null) cursor = jumped;
            else if (k.name === "escape") {
              if (typing && filter) typing = false;
              else if (filter !== null) {
                typing = false;
                filter = null;
              } else return done(null);
            } else if (typing) {
              if (id === "typing.delete-word") search(lessWord(filter ?? ""));
              else if (k.name === "backspace") search((filter ?? "").slice(0, -1));
              else if (printable(k)) search((filter ?? "") + k.sequence);
              else return;
            } else if (id === "popup.filter") {
              typing = true;
              filter ??= "";
            } else if (keymap.keysOf("app.help").includes(strokeOf(k))) return done(null);
            else return;
            draw();
          },
          paste: (text) => {
            if (!typing) return;
            search((filter ?? "") + text.replace(/\s+/g, " "));
            draw();
          },
        },
        "ok",
      );
    });
  }

  /** A one-line text field. Resolves with the text (trimmed), or null on esc. `validate` returns an error. */
  text(
    title: string,
    o: { initial?: string; note?: Seg[][]; secret?: boolean; placeholder?: string; validate?: (s: string) => string | null } = {},
  ): Promise<string | null> {
    return new Promise((resolve) => {
      let value = o.initial ?? "";
      let error = "";
      const draw = () => {
        const room = this.width - 10;
        const shownValue = o.secret ? "•".repeat(value.length) : plain(value);
        const tail = Bun.stringWidth(shownValue) > room ? `…${shownValue.slice(-(room - 1))}` : shownValue;
        const body: Seg[][] = [...(o.note ?? [])];
        if (o.note?.length) body.push([]);
        body.push(value ? [{ text: "› " }, { text: tail, bold: true }, { text: "▏", fg: theme.focus }] : [{ text: "› " }, dimSeg(o.placeholder ?? "")]);
        if (error) body.push([], [{ text: plain(error), fg: theme.failure }]);
        this.paint(title, body, keys(["enter", "ok"], [keymap.hint("text.clear"), "clear"], ["esc", "back"]));
      };
      const done = (v: string | null) => {
        this.close();
        resolve(v);
      };
      this.show(
        {
          draw,
          mode: () => "text",
          key: (k, id) => {
            if (isEnter(k)) {
              const v = value.trim();
              error = o.validate?.(v) ?? "";
              if (!error) return done(v);
            } else if (k.name === "escape") return done(null);
            else if (k.name === "backspace") value = value.slice(0, -1);
            else if (id === "text.clear") value = "";
            else if (printable(k)) value += k.sequence;
            else return;
            if (k.name !== "return" && k.name !== "enter") error = "";
            draw();
          },
          paste: (text) => {
            value += text.replace(/[\r\n]+/g, o.secret ? "" : " ");
            error = "";
            draw();
          },
        },
        "ok",
      );
    });
  }

  /** A yes/no question (amber). `safe`: "no" is the suggested choice and the cursor starts on it (for something that
   * can't be taken back lightly). */
  async confirm(title: string, body: Seg[][], yes = "Yes", no = "No", o: { safe?: boolean } = {}): Promise<boolean> {
    const items = [
      { label: yes, value: true, default: !o.safe },
      { label: no, value: false, default: !!o.safe },
    ];
    return (await this.pick(title, items, { note: body, tone: "ask" })) === true;
  }

  /** Several choices: space toggles the row under the cursor (`✓` when chosen), enter keeps the choice, esc leaves
   * it as it was (null). `chosen`: what starts chosen. */
  pickMany<T>(title: string, items: { label: string; hint?: string; value: T }[], o: { chosen?: T[]; note?: Seg[][] } = {}): Promise<T[] | null> {
    return new Promise((resolve) => {
      const on = new Set(items.flatMap((it, i) => (o.chosen?.includes(it.value) ? [i] : [])));
      let cursor = 0;
      let offset = 0;
      const labelW = Math.min(36, Math.max(...items.map((i) => Bun.stringWidth(i.label)), 4));
      const draw = () => {
        if (cursor < offset) offset = cursor;
        if (cursor >= offset + ROWS) offset = cursor - ROWS + 1;
        const body: Seg[][] = [...(o.note ?? [])];
        if (o.note?.length) body.push([]);
        if (!items.length) body.push([dimSeg("  nothing to choose from")]);
        items.slice(offset, offset + ROWS).forEach((item, n) => {
          const i = offset + n;
          const label = cut(plain(item.label), labelW).padEnd(labelW);
          const row: Seg[] = [
            i === cursor ? { text: "▶ ", fg: theme.focus, bold: true } : { text: "  " },
            on.has(i) ? { text: "✓ ", fg: theme.focus, bold: true } : dimSeg("· "),
            i === cursor ? { text: label, fg: theme.focus, bold: true } : { text: label },
          ];
          if (item.hint) row.push(dimSeg(`  ${cut(plain(item.hint), this.width - labelW - 14)}`));
          body.push(row);
        });
        if (items.length > ROWS) body.push([dimSeg(`  ${offset + 1}–${Math.min(offset + ROWS, items.length)} of ${items.length}`)]);
        body.push([dimSeg(`  ${on.size} chosen`)]);
        this.paint(title, body, keys([keymap.pair("move.down", "move.up"), "move"], [keymap.hint("popup.choose"), "choose"], ["enter", "done"], ["esc", "back"]));
      };
      const done = (v: T[] | null) => {
        this.close();
        resolve(v);
      };
      this.show({
        draw,
        mode: () => "popup",
        key: (k, id) => {
          if (isEnter(k)) return done(items.filter((_, i) => on.has(i)).map((i) => i.value));
          if (k.name === "escape") return done(null);
          const jumped = this.jumpTo(id, cursor, items.length);
          if (jumped !== null) cursor = jumped;
          else if (id === "popup.choose") {
            if (on.has(cursor)) on.delete(cursor);
            else if (items[cursor]) on.add(cursor);
          } else return;
          draw();
        },
      }, "ok");
    });
  }

  /**
   * Asks for a key by having it pressed, as VS Code does: each press shows as a pill, two at most (a third starts over).
   * enter keeps what's shown, esc leaves it. `says`: a line about the key so far, such as what has it already.
   */
  record(title: string, id: ActionId, o: { says?: (key: string) => Seg | null } = {}): Promise<string | null> {
    return new Promise((resolve) => {
      let strokes: string[] = [];
      const key = () => strokes.join(" ");
      const why = () => (strokes.length ? unusable(id, key()) : null);
      const draw = () => {
        const bad = why();
        const said: Seg | null = bad ? { text: bad, fg: theme.failure } : strokes.length ? (o.says?.(key()) ?? null) : null;
        const shown = strokes.flatMap((s): Seg[] => [...pill(showKey(s), theme.lime), { text: " " }]);
        this.paint(
          title,
          [[{ text: "Press the key you want, or two one after the other." }], [], strokes.length ? shown : [dimSeg("waiting for a key…")], said ? [said] : []],
          keys(...(strokes.length && !bad ? [["enter", "save"] as [string, string]] : []), ["esc", "cancel"]),
        );
      };
      const done = (v: string | null) => {
        this.close();
        resolve(v);
      };
      this.show(
        {
          draw,
          key: (k) => {
            const s = strokeOf(k);
            if (s === "esc") return done(null);
            if (s === "enter") {
              if (strokes.length && !why()) done(key());
              return;
            }
            strokes = strokes.length === 2 || why() ? [s] : [...strokes, s];
            draw();
          },
        },
        "ok",
      );
    });
  }

  /** Something to read; enter or esc closes it. */
  message(title: string, body: Seg[][], tone: Tone = "ok"): Promise<void> {
    return new Promise((resolve) => {
      this.show(
        {
          draw: () => this.paint(title, body, keys(["enter", "close"])),
          key: (k) => {
            if (isEnter(k) || k.name === "escape") {
              this.close();
              resolve();
            }
          },
        },
        tone,
      );
    });
  }

  /** A spinner while `work` runs; keys are ignored meanwhile. Resolves with what `work` resolves to. */
  async busy<T>(title: string, text: string, work: Promise<T>): Promise<T> {
    const draw = () => this.paint(title, [[{ text: SPIN[ticker.n % SPIN.length]!, fg: theme.cyan }, { text: ` ${plain(text)}` }]], [dimSeg("working…")]);
    this.show({ draw, key: () => {} }, "ok");
    this.offTick = ticker.on(() => draw());
    try {
      return await work;
    } finally {
      this.close();
    }
  }
}
