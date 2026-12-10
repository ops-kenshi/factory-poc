// Popups that ask something and resolve with the answer (docs/tui-theme.md "Popups and prompts"): pick lists,
// text fields, confirmations, messages and a busy spinner. One at a time, centred over the screen. While one is
// up the screen's keys are off: route keypresses and pastes through `key()` / `paste()` first.
import type { BoxRenderable, CliRenderer, KeyEvent } from "@opentui/core";
import { ticker } from "./list.ts";
import { Popup } from "./popup.ts";
import { cut, dimSeg, keys, plain, type Seg } from "./text.ts";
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

  constructor(
    private renderer: CliRenderer,
    parent: BoxRenderable,
    readonly width = 72,
  ) {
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
    this.renderer.requestRender();
  }

  private paint(title: string, body: Seg[][], keyLine: Seg[]): void {
    // As tall as the screen allows (lists scroll within ROWS themselves).
    this.popup.set(title, body, keyLine, Math.max(4, this.renderer.height - 4));
    const n = this.popup.node;
    n.left = Math.max(0, Math.floor((this.renderer.width - this.width) / 2));
    n.top = Math.max(0, Math.floor((this.renderer.height - n.height) / 3));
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
