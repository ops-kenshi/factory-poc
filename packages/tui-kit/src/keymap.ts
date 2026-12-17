// Which key does what (docs/tui-theme.md "Keyboard"). One live `keymap`, like `theme`: the defaults of actions.ts with
// the user's changes over them. A key is written as one press (`s`, `G`, `ctrl+p`, `space`) or two (`g g`).
import type { KeyEvent } from "@opentui/core";
import { type Action, type ActionId, ACTIONS, type Mode, MODES, TYPED } from "./actions.ts";

/** How long the first of two presses waits for the second. */
export const CHORD_MS = 400;
/** Rows "five rows down" and "up" move. */
export const JUMP_ROWS = 5;
/** Presses that always do what they do now. */
const RESERVED = ["enter", "esc", "tab", "shift+tab", "up", "down", "left", "right", "backspace", "ctrl+c"];
const NAMES: Record<string, string> = { return: "enter", escape: "esc", linefeed: "ctrl+j", " ": "space" };
const MODS = ["ctrl", "alt", "shift", "cmd"];

/** A keypress as it's written, the same however the terminal sends it. */
export function strokeOf(k: KeyEvent): string {
  const mods = k.ctrl || k.meta || k.option || k.super;
  if (!mods && [...k.sequence].length === 1 && k.sequence > " " && k.sequence !== "\x7f") return k.sequence;
  const name = NAMES[k.name] ?? k.name.toLowerCase();
  if (!mods && k.shift && name.length === 1) return name.toUpperCase();
  return [k.ctrl && "ctrl", (k.meta || k.option) && "alt", k.shift && "shift", k.super && "cmd", name].filter(Boolean).join("+");
}

// One press as written by hand, with its modifiers in order; null when it isn't one.
function readStroke(text: string): string | null {
  const mods = new Set<string>();
  let rest = text;
  for (let m: string | undefined; (m = MODS.find((x) => rest.toLowerCase().startsWith(`${x}+`) && rest.length > x.length + 1)); ) {
    mods.add(m);
    rest = rest.slice(m.length + 1);
  }
  const one = [...rest].length === 1;
  if (!one && !/^[a-z0-9]+$/i.test(rest)) return null;
  return [...MODS.filter((m) => mods.has(m)), mods.size || !one ? rest.toLowerCase() : rest].join("+");
}

/** A key as saved, spelled as strokeOf does; null when it can't be read. */
export function readKey(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const strokes = text.trim().split(/\s+/).map(readStroke);
  return text.trim() && strokes.length <= 2 && strokes.every((s) => s !== null) ? strokes.join(" ") : null;
}

/** A key as shown: `gg`, `ctrl+k s`. */
export const showKey = (key: string) => (key.split(" ").every((s) => [...s].length === 1) ? key.replaceAll(" ", "") : key);

const ALL: readonly Action[] = ACTIONS;
const byId = new Map(ALL.map((a) => [a.id, a]));
const together = (a: Action, b: Action) => Object.values(MODES).some((places) => (places as readonly string[]).includes(a.place) && (places as readonly string[]).includes(b.place));
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Why a key can't be this action's whatever the others have, or null. */
export function unusable(id: ActionId, key: string): string | null {
  const reserved = key.split(" ").find((s) => RESERVED.includes(s));
  if (reserved) return `${reserved} always does what it does now`;
  if (TYPED.includes(byId.get(id)!.place) && ([...key.split(" ")[0]!].length === 1 || key.startsWith("space"))) return "letters are typed here: add ctrl or alt";
  return null;
}

class Keymap {
  // The changed actions' keys.
  private own = new Map<string, string[]>();
  private subs = new Set<() => void>();

  keysOf(id: ActionId): string[] {
    return this.own.get(id) ?? byId.get(id)!.keys;
  }
  changed(id: ActionId): boolean {
    return this.own.has(id);
  }

  /** An action's first key, as shown; "" when it has none. */
  hint(id: ActionId): string {
    const k = this.keysOf(id)[0];
    return k === undefined ? "" : showKey(k);
  }
  /** In a sentence, where there has to be something. */
  say(id: ActionId): string {
    return this.hint(id) || `(no key for “${byId.get(id)!.name}”)`;
  }
  /** Two actions' keys together: `j/k`, `ctrl+n/p`. */
  pair(a: ActionId, b: ActionId): string {
    const [x, y] = [this.hint(a), this.hint(b)];
    if (!x || !y) return x || y;
    const mod = x.slice(0, x.lastIndexOf("+") + 1);
    return mod && y.startsWith(mod) && y.length > mod.length ? `${x}/${y.slice(mod.length)}` : `${x}/${y}`;
  }

  /** What's different from the defaults, for saving. */
  overrides(): Record<string, string[]> {
    return Object.fromEntries(this.own);
  }
  /** Takes saved changes. What can't be read, or isn't an action any more, is left out. */
  load(saved: unknown) {
    this.own.clear();
    if (saved && typeof saved === "object")
      for (const [id, keys] of Object.entries(saved)) {
        const a = byId.get(id);
        if (!a || !Array.isArray(keys)) continue;
        const read = [...new Set(keys.map(readKey).filter((k): k is string => k !== null && !unusable(id as ActionId, k)))];
        // An empty list is an action without a key, on purpose; one with nothing readable in it is a mistake.
        if ((!read.length && (keys.length || a.needed)) || same(read, a.keys)) continue;
        this.own.set(id, read);
      }
    this.tell();
  }

  /** The other actions that have this key where `id` works. */
  taken(id: ActionId, key: string): Action[] {
    const me = byId.get(id)!;
    return ALL.filter((a) => a.id !== id && together(a, me) && this.keysOf(a.id as ActionId).includes(key));
  }

  /**
   * Gives `id` the key, in place of `old` (null: one more). The actions that have it get `old` instead, or just lose it.
   * Returns why not, with nothing changed, when that would leave two with one key or one that needs a key without.
   */
  give(id: ActionId, old: string | null, key: string): string | null {
    const before = new Map(this.own);
    const losers = this.taken(id, key);
    const mine = this.keysOf(id);
    this.put(id, old === null ? [...mine, key] : mine.map((k) => (k === old ? key : k)));
    let why: string | null = null;
    for (const l of losers) {
      const lid = l.id as ActionId;
      this.put(lid, this.keysOf(lid).flatMap((k) => (k !== key ? [k] : old === null ? [] : [old])));
      if (!this.keysOf(lid).length) why ??= `“${l.name}” would have no key left`;
      if (old !== null) {
        why ??= unusable(lid, old);
        const also = this.taken(lid, old)[0];
        if (also) why ??= `“${l.name}” would get ${showKey(old)}, which “${also.name}” has`;
      }
    }
    if (why) this.own = before;
    else this.tell();
    return why;
  }

  /** Takes a key away. Returns why not. */
  remove(id: ActionId, key: string): string | null {
    const left = this.keysOf(id).filter((k) => k !== key);
    if (!left.length && byId.get(id)!.needed) return `“${byId.get(id)!.name}” needs a key`;
    this.put(id, left);
    this.tell();
    return null;
  }

  /** Back to the default, and so are the actions that took one of its keys, as after a swap. Returns those. */
  reset(id: ActionId): Action[] {
    const also: Action[] = [];
    const back = (one: ActionId) => {
      this.own.delete(one);
      for (const k of byId.get(one)!.keys)
        for (const a of this.taken(one, k)) {
          also.push(a);
          back(a.id as ActionId);
        }
    };
    back(id);
    this.tell();
    return also;
  }
  resetAll() {
    this.own.clear();
    this.tell();
  }

  /** Called after every change. Returns the off switch. */
  onChange(fn: () => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }

  private put(id: ActionId, keys: string[]) {
    const list = [...new Set(keys)];
    if (same(list, byId.get(id)!.keys)) this.own.delete(id);
    else this.own.set(id, list);
  }
  private tell() {
    for (const f of this.subs) f();
  }
}
export const keymap = new Keymap();

/** Reads keypresses into actions, for whatever has the keys. */
export class Keys {
  private first: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** `late`: the first of two presses was an action of its own, and no second one came. */
  constructor(private late: (id: ActionId) => void) {}

  /** The action a press does in `mode`, "waiting" when it may be the first of two, or null when it's no action. */
  press(mode: Mode, k: KeyEvent): ActionId | "waiting" | null {
    const stroke = strokeOf(k);
    const first = this.first;
    this.forget();
    // A second press that doesn't go with the first is one of its own, and the first is dropped.
    const both = first === null ? null : this.find(mode, `${first} ${stroke}`);
    if (both) return both;
    const now = this.find(mode, stroke);
    if (!this.starts(mode, stroke)) return now;
    this.first = stroke;
    this.timer = setTimeout(() => {
      this.forget();
      if (now) this.late(now);
    }, CHORD_MS);
    return "waiting";
  }

  forget() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.first = null;
  }

  private list(mode: Mode): Action[] {
    return MODES[mode].flatMap((p) => ALL.filter((a) => a.place === p));
  }
  private find(mode: Mode, key: string): ActionId | null {
    return (this.list(mode).find((a) => keymap.keysOf(a.id as ActionId).includes(key) || a.fixed?.includes(key))?.id as ActionId) ?? null;
  }
  private starts(mode: Mode, stroke: string): boolean {
    return this.list(mode).some((a) => keymap.keysOf(a.id as ActionId).some((k) => k.startsWith(`${stroke} `)));
  }
}

/** How many rows an action moves a cursor, or null when it doesn't. */
export function rowsOf(id: ActionId | null): number | null {
  switch (id) {
    case "move.down":
    case "typing.next":
      return 1;
    case "move.up":
    case "typing.prev":
      return -1;
    case "move.top":
      return -Infinity;
    case "move.bottom":
      return Infinity;
    case "move.page-down":
      return JUMP_ROWS;
    case "move.page-up":
      return -JUMP_ROWS;
    default:
      return null;
  }
}
