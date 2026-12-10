// Popups that ask something and resolve with the answer (docs/tui-theme.md "Popups and prompts"): pick lists,
// text fields, confirmations, messages and a busy spinner. One at a time, centred over the screen. While one is
// up the screen's keys are off: route keypresses and pastes through `key()` / `paste()` first.
import type { BoxRenderable, CliRenderer, KeyEvent } from "@opentui/core";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type DirEntry, listDir, repoBranch, tildify } from "./browse.ts";
import { ticker } from "./list.ts";
import { Popup } from "./popup.ts";
import { cut, dimSeg, keys, plain, type Seg, wrapSegs } from "./text.ts";
import { theme } from "./theme.ts";

export type PickItem<T> = {
  label: string;
  // Dim text after the label (a value, a count).
  hint?: string;
  value: T;
  // Marked ` · current` when the cursor isn't on it.
  current?: boolean;
  // Marked `❯`: the suggested choice.
  default?: boolean;
};

type Tone = "ok" | "ask";

// What the folder browser resolves with: a folder, or "type a path" from the folder it was in.
export type BrowseResult = { kind: "path"; path: string } | { kind: "type"; dir: string };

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
type Handler = { key: (k: KeyEvent) => void; paste?: (text: string) => void; draw: () => void };

const SPIN = ["|", "/", "-", "\\"];
const ROWS = 12;

const isEnter = (k: KeyEvent) => k.name === "return" || k.name === "enter";
const printable = (k: KeyEvent) => !k.ctrl && !k.meta && k.sequence.length === 1 && k.sequence >= " " && k.sequence !== "\x7f";

export class Modals {
  private popup: Popup;
  private active: Handler | null = null;
  private offTick: (() => void) | null = null;
  // Flows (a run of popups, such as onboarding) under way: keys stay off the screen between their popups too.
  private flows = 0;
  // The open popup's width: `width`, or wider for the folder browser.
  private boxWidth: number;

  constructor(
    private renderer: CliRenderer,
    parent: BoxRenderable,
    readonly width = 72,
  ) {
    this.boxWidth = width;
    this.popup = new Popup(renderer, { position: "absolute", width, zIndex: 20, backgroundColor: theme.bg });
    this.popup.visible = false;
    parent.add(this.popup.node);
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

  /** Give a keypress to the open popup. True when a popup or a flow is open (the screen should ignore the key). */
  key(k: KeyEvent): boolean {
    if (!this.active) return this.flows > 0;
    this.active.key(k);
    return true;
  }

  paste(text: string): boolean {
    if (!this.active) return false;
    this.active.paste?.(text);
    return true;
  }

  private show(h: Handler, tone: Tone): void {
    this.active = h;
    this.popup.tone = tone;
    this.popup.visible = true;
    h.draw();
  }

  private close(): void {
    this.active = null;
    this.offTick?.();
    this.offTick = null;
    this.popup.visible = false;
    if (this.boxWidth !== this.width) {
      this.boxWidth = this.width;
      this.popup.resize(this.width);
    }
    this.renderer.requestRender();
  }

  private paint(title: string, body: Seg[][], keyLine: Seg[], right?: string): void {
    // As tall as the screen allows (lists scroll within ROWS themselves).
    const height = this.popup.set(title, body, keyLine, Math.max(4, this.renderer.height - 4), right);
    const n = this.popup.node;
    n.left = Math.max(0, Math.floor((this.renderer.width - this.boxWidth) / 2));
    n.top = Math.max(0, Math.floor((this.renderer.height - height) / 3));
  }

  /** A pick list. Resolves with the picked value, or null on esc. `/` filters by label. */
  pick<T>(
    title: string,
    items: PickItem<T>[],
    // `start`: the row the cursor starts on (else the current one, else the default).
    o: { note?: Seg[][]; tone?: Tone; cancel?: string; start?: number } = {},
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
          if (item.default) row.push({ text: " ❯", fg: accent });
          if (item.hint) row.push(dimSeg(`  ${cut(plain(item.hint), this.width - labelW - 12)}`));
          if (item.current && !on) row.push(dimSeg(" · current"));
          body.push(row);
        });
        if (list.length > ROWS) body.push([dimSeg(`  ${offset + 1}–${Math.min(offset + ROWS, list.length)} of ${list.length}`)]);
        this.paint(
          title,
          body,
          filter !== null
            ? keys(["type", "filter"], ["enter", "pick"], ["esc", "clear"])
            : keys(["j/k", "move"], ["/", "filter"], ["enter", "pick"], ["esc", o.cancel ?? "back"]),
        );
      };
      const done = (v: T | null) => {
        this.close();
        resolve(v);
      };
      this.show(
        {
          draw,
          key: (k) => {
            const list = shown();
            if (isEnter(k)) return list[cursor] ? done(list[cursor]!.value) : undefined;
            if (k.name === "escape") {
              if (filter !== null) filter = null;
              else return done(null);
            } else if (k.name === "down" || (filter === null && k.name === "j")) cursor = Math.min(list.length - 1, cursor + 1);
            else if (k.name === "up" || (filter === null && k.name === "k")) cursor = Math.max(0, cursor - 1);
            else if (filter === null && k.sequence === "/") filter = "";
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
   * A folder browser like yazi, nearly as big as the screen: the parent folder, the folder you're in, and a preview
   * of the one under the cursor (its folders, its files dim, and its branch when it's a git repo). The folder you're
   * in is shown at the top right. j/k move, l goes into a folder, h back up, enter picks the folder under the cursor
   * (the `./` row is the folder you're in), / filters, . shows hidden folders, ~ goes home, and t (with `allowType`)
   * resolves with "type a path" so a caller can ask for one that doesn't exist yet. Null on esc.
   */
  browse(title: string, o: { start: string; note?: Seg[][]; allowType?: boolean; home?: string }): Promise<BrowseResult | null> {
    return new Promise((done_) => {
      const home = o.home ?? homedir();
      let dir = resolve(o.start);
      let hidden = false;
      let filter: string | null = null;
      let offset = 0;
      // Where the cursor was in each folder, for coming back to it.
      const memory = new Map<string, number>();
      const cache = new Map<string, ReturnType<typeof listDir>>();
      const list = (path: string, dirsOnly: boolean) => {
        const key = `${hidden}:${dirsOnly}:${path}`;
        let v = cache.get(key);
        if (!v) {
          v = listDir(path, { hidden, dirsOnly });
          cache.set(key, v);
        }
        return v;
      };
      // The folder you're in: `./` first, then its folders (filtered).
      const items = () => {
        const { entries, error } = list(dir, true);
        const words = (filter ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        const shown = words.length ? entries.filter((e) => words.every((w) => e.name.toLowerCase().includes(w))) : entries;
        const self: DirEntry = { name: ".", dir: true, repo: existsSync(join(dir, ".git")) };
        return { items: [self, ...shown], total: entries.length, error };
      };
      const first = () => (items().items.length > 1 ? 1 : 0);
      let cursor = first();
      const go = (to: string, focus?: string) => {
        memory.set(dir, cursor);
        dir = to;
        filter = null;
        offset = 0;
        const now = items().items;
        cursor = focus ? Math.max(0, now.findIndex((e) => e.name === focus)) : (memory.get(to) ?? first());
      };

      const draw = () => {
        const width = Math.max(60, Math.min(this.renderer.width - 4, 150));
        this.boxWidth = width;
        this.popup.resize(width);
        const inner = width - 4;
        const sep: Seg = { text: " │ ", fg: theme.border };
        const pw = Math.max(12, Math.floor(inner * 0.2));
        const cw = Math.floor((inner - pw - 6) * 0.45);
        const vw = inner - pw - cw - 6;
        const note = o.note ?? [];
        const noteRows = note.flatMap((l) => wrapSegs(l, inner)).length + (note.length ? 1 : 0);
        const rows = Math.max(5, Math.min(40, this.renderer.height - 8 - noteRows - (filter !== null ? 1 : 0)));

        const { items: here, total, error } = items();
        cursor = Math.max(0, Math.min(cursor, here.length - 1));
        if (cursor < offset) offset = cursor;
        if (cursor >= offset + rows) offset = cursor - rows + 1;

        // The parent folder, with the one you're in bold.
        const parentCol: Seg[][] = [];
        if (dir !== "/") {
          const up = list(dirname(dir), true).entries;
          const at = up.findIndex((e) => e.name === basename(dir));
          const start = Math.max(0, Math.min(at - Math.floor(rows / 2), up.length - rows));
          for (const [i, e] of up.slice(start, start + rows).entries()) {
            const mine = start + i === at;
            parentCol.push([{ text: `  ${plain(e.name)}/`, bold: mine, fg: mine ? undefined : theme.dim }]);
          }
        }

        // The folder you're in.
        const accent = theme.focus;
        const curCol: Seg[][] = here.slice(offset, offset + rows).map((e, i) => {
          const on = offset + i === cursor;
          const label = e.name === "." ? "./" : `${plain(e.name)}/`;
          const row: Seg[] = [{ text: `${on ? "▶" : " "} ${cut(label, cw - 2 - (e.repo ? 4 : 0))}`, fg: on ? accent : undefined, bold: on }];
          if (e.name === ".") row.push(dimSeg("  this folder"));
          if (e.repo) row.push(dimSeg(" git"));
          return row;
        });
        if (error) curCol.push([dimSeg(`  ${error}`)]);
        else if (!total) curCol.push([dimSeg("  no folders in here")]);

        // A preview of the folder under the cursor.
        const target = here[cursor] && here[cursor]!.name !== "." ? join(dir, here[cursor]!.name) : dir;
        const prevCol: Seg[][] = [];
        if (existsSync(join(target, ".git"))) prevCol.push([{ text: `git repo · ${plain(repoBranch(target) ?? "unknown branch")}`, fg: theme.focus }], []);
        const inside = list(target, false);
        if (inside.error) prevCol.push([dimSeg(inside.error)]);
        else if (!inside.entries.length) prevCol.push([dimSeg("empty folder")]);
        for (const e of inside.entries.slice(0, rows - prevCol.length)) prevCol.push(e.dir ? [{ text: `${plain(e.name)}/` }] : [dimSeg(plain(e.name))]);

        const body: Seg[][] = [...note];
        if (note.length) body.push([]);
        if (filter !== null) body.push([{ text: `/${plain(filter)}`, bold: true }, dimSeg(`  ${here.length - 1} of ${total}`)]);
        for (let r = 0; r < rows; r++) body.push([...fit(parentCol[r] ?? [], pw), sep, ...fit(curCol[r] ?? [], cw), sep, ...fit(prevCol[r] ?? [], vw)]);
        this.paint(
          title,
          body,
          filter !== null
            ? keys(["type", "filter"], ["enter", "pick"], ["esc", "clear"])
            : keys(
                ["j/k", "move"],
                ["l", "open"],
                ["h", "up"],
                ["enter", "pick"],
                ["/", "filter"],
                [".", hidden ? "hide dot folders" : "dot folders"],
                ["~", "home"],
                ...((o.allowType ? [["t", "type a path"]] : []) as [string, string][]),
                ["esc", "back"],
              ),
          tildify(dir, home),
        );
      };
      const done = (v: BrowseResult | null) => {
        this.close();
        done_(v);
      };
      const into = () => {
        const it = items().items[cursor];
        if (!it || it.name === ".") return false;
        go(join(dir, it.name));
        return true;
      };
      const up = () => {
        if (dir === "/") return false;
        go(dirname(dir), basename(dir));
        return true;
      };
      this.show(
        {
          draw,
          key: (k) => {
            const now = items().items;
            if (isEnter(k)) {
              const it = now[cursor];
              return it ? done({ kind: "path", path: it.name === "." ? dir : join(dir, it.name) }) : undefined;
            }
            if (k.name === "escape") {
              if (filter === null) return done(null);
              filter = null;
            } else if (k.name === "down" || (filter === null && k.name === "j")) cursor = Math.min(now.length - 1, cursor + 1);
            else if (k.name === "up" || (filter === null && k.name === "k")) cursor = Math.max(0, cursor - 1);
            else if (k.name === "right" || (filter === null && k.name === "l")) {
              if (!into()) return;
            } else if (k.name === "left" || (filter === null && k.name === "h")) {
              if (!up()) return;
            } else if (filter !== null) {
              if (k.name === "backspace") filter = filter.slice(0, -1);
              else if (printable(k)) filter += k.sequence;
              else return;
              cursor = first();
            } else if (k.sequence === "g") cursor = 0;
            else if (k.sequence === "G") cursor = now.length - 1;
            else if (k.sequence === "/") filter = "";
            else if (k.sequence === "~") go(home);
            else if (k.sequence === ".") {
              const name = now[cursor]?.name;
              hidden = !hidden;
              cursor = Math.max(0, items().items.findIndex((e) => e.name === name));
            } else if (k.sequence === "t" && o.allowType) return done({ kind: "type", dir });
            else return;
            draw();
          },
          paste: (text) => {
            if (filter === null) return;
            filter += text.replace(/\s+/g, " ");
            cursor = first();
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
        this.paint(title, body, keys(["enter", "ok"], ["ctrl-u", "clear"], ["esc", "back"]));
      };
      const done = (v: string | null) => {
        this.close();
        resolve(v);
      };
      this.show(
        {
          draw,
          key: (k) => {
            if (isEnter(k)) {
              const v = value.trim();
              error = o.validate?.(v) ?? "";
              if (!error) return done(v);
            } else if (k.name === "escape") return done(null);
            else if (k.name === "backspace") value = value.slice(0, -1);
            else if (k.ctrl && k.name === "u") value = "";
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

  /** A yes/no question (amber). */
  async confirm(title: string, body: Seg[][], yes = "Yes", no = "No"): Promise<boolean> {
    return (await this.pick(title, [{ label: yes, value: true, default: true }, { label: no, value: false }], { note: body, tone: "ask" })) === true;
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
