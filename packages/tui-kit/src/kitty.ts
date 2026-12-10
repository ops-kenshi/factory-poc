// Pictures as Kitty graphics with Unicode placeholders, as cards (textual_image) and yazi draw them: the image is sent
// to the terminal once, given a virtual placement c x r cells, and shown wherever its placeholder cells are written as
// text (U+10EEEE, a mark for the row and one for the column, the image id in the text colour). tmux redraws them like
// any text, so a picture scrolls, is covered by a popup, and comes and goes with its pane; inside tmux, the commands
// that send the image go through its passthrough. OpenTUI's own Kitty drawing places images at a cursor position,
// which tmux doesn't know about, so inside tmux it falls back to half cells.
import type { CliRenderer, NativeImage } from "@opentui/core";
import { RGBA } from "@opentui/core";
import { deflateSync } from "node:zlib";
import type { Seg } from "./text.ts";

const PLACEHOLDER = "\u{10EEEE}";
// Kitty's rowcolumn-diacritics: the mark for each row / column number (and the id's high byte).
// prettier-ignore
const DIACRITICS = [
  0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f, 0x0346, 0x034a, 0x034b, 0x034c,
  0x0350, 0x0351, 0x0352, 0x0357, 0x035b, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367, 0x0368, 0x0369,
  0x036a, 0x036b, 0x036c, 0x036d, 0x036e, 0x036f, 0x0483, 0x0484, 0x0485, 0x0486, 0x0487, 0x0592,
  0x0593, 0x0594, 0x0595, 0x0597, 0x0598, 0x0599, 0x059c, 0x059d, 0x059e, 0x059f, 0x05a0, 0x05a1,
  0x05a8, 0x05a9, 0x05ab, 0x05ac, 0x05af, 0x05c4, 0x0610, 0x0611, 0x0612, 0x0613, 0x0614, 0x0615,
  0x0616, 0x0617, 0x0657, 0x0658, 0x0659, 0x065a, 0x065b, 0x065d, 0x065e, 0x06d6, 0x06d7, 0x06d8,
  0x06d9, 0x06da, 0x06db, 0x06dc, 0x06df, 0x06e0, 0x06e1, 0x06e2, 0x06e4, 0x06e7, 0x06e8, 0x06eb,
  0x06ec, 0x0730, 0x0732, 0x0733, 0x0735, 0x0736, 0x073a, 0x073d, 0x073f, 0x0740, 0x0741, 0x0743,
  0x0745, 0x0747, 0x0749, 0x074a, 0x07eb, 0x07ec, 0x07ed, 0x07ee, 0x07ef, 0x07f0, 0x07f1, 0x07f3,
  0x0816, 0x0817, 0x0818, 0x0819, 0x081b, 0x081c, 0x081d, 0x081e, 0x081f, 0x0820, 0x0821, 0x0822,
  0x0823, 0x0825, 0x0826, 0x0827, 0x0829, 0x082a, 0x082b, 0x082c, 0x082d, 0x0951, 0x0953, 0x0954,
  0x0f82, 0x0f83, 0x0f86, 0x0f87, 0x135d, 0x135e, 0x135f, 0x17dd, 0x193a, 0x1a17, 0x1a75, 0x1a76,
  0x1a77, 0x1a78, 0x1a79, 0x1a7a, 0x1a7b, 0x1a7c, 0x1b6b, 0x1b6d, 0x1b6e, 0x1b6f, 0x1b70, 0x1b71,
  0x1b72, 0x1b73, 0x1cd0, 0x1cd1, 0x1cd2, 0x1cda, 0x1cdb, 0x1ce0, 0x1dc0, 0x1dc1, 0x1dc3, 0x1dc4,
  0x1dc5, 0x1dc6, 0x1dc7, 0x1dc8, 0x1dc9, 0x1dcb, 0x1dcc, 0x1dd1, 0x1dd2, 0x1dd3, 0x1dd4, 0x1dd5,
  0x1dd6, 0x1dd7, 0x1dd8, 0x1dd9, 0x1dda, 0x1ddb, 0x1ddc, 0x1ddd, 0x1dde, 0x1ddf, 0x1de0, 0x1de1,
  0x1de2, 0x1de3, 0x1de4, 0x1de5, 0x1de6, 0x1dfe, 0x20d0, 0x20d1, 0x20d4, 0x20d5, 0x20d6, 0x20d7,
  0x20db, 0x20dc, 0x20e1, 0x20e7, 0x20e9, 0x20f0, 0x2cef, 0x2cf0, 0x2cf1, 0x2de0, 0x2de1, 0x2de2,
  0x2de3, 0x2de4, 0x2de5, 0x2de6, 0x2de7, 0x2de8, 0x2de9, 0x2dea, 0x2deb, 0x2dec, 0x2ded, 0x2dee,
  0x2def, 0x2df0, 0x2df1, 0x2df2, 0x2df3, 0x2df4, 0x2df5, 0x2df6, 0x2df7, 0x2df8, 0x2df9, 0x2dfa,
  0x2dfb, 0x2dfc, 0x2dfd, 0x2dfe, 0x2dff, 0xa66f, 0xa67c, 0xa67d, 0xa6f0, 0xa6f1, 0xa8e0, 0xa8e1,
  0xa8e2, 0xa8e3, 0xa8e4, 0xa8e5, 0xa8e6, 0xa8e7, 0xa8e8, 0xa8e9, 0xa8ea, 0xa8eb, 0xa8ec, 0xa8ed,
  0xa8ee, 0xa8ef, 0xa8f0, 0xa8f1, 0xaab0, 0xaab2, 0xaab3, 0xaab7, 0xaab8, 0xaabe, 0xaabf, 0xaac1,
  0xfe20, 0xfe21, 0xfe22, 0xfe23, 0xfe24, 0xfe25, 0xfe26, 0x10a0f, 0x10a38, 0x1d185, 0x1d186, 0x1d187,
  0x1d188, 0x1d189, 0x1d1aa, 0x1d1ab, 0x1d1ac, 0x1d1ad, 0x1d242, 0x1d243, 0x1d244,
].map((c) => String.fromCodePoint(c));
// The most rows or columns a placement can have (one mark each).
export const KITTY_MOST = DIACRITICS.length;
// Base64 per command (the protocol's limit).
const CHUNK = 4096;

// Whether the terminal shows Kitty graphics, decided as cards and yazi do: by its name (inside tmux, the one tmux says
// its client is), else by OpenTUI's probe. Unicode placeholders also need the text colour exact (24-bit).
export function kittyTerminal(renderer: CliRenderer, env = process.env): boolean {
  if (renderer.capabilities && !renderer.capabilities.rgb) return false;
  let name = `${env.TERM_PROGRAM ?? ""} ${env.TERM ?? ""}`;
  if (env.TMUX) {
    const done = Bun.spawnSync(["tmux", "display", "-p", "#{client_termtype} #{client_termname}"], { stderr: "ignore" });
    name = done.stdout.toString();
  }
  return /ghostty|kitty/i.test(name) || (!env.TMUX && renderer.capabilities?.kitty_graphics === true);
}

// Lets this pane's programs talk to the terminal through tmux (this pane only, as cards and yazi do).
export function allowPassthrough(env = process.env): void {
  if (env.TMUX && env.TMUX_PANE) Bun.spawnSync(["tmux", "set", "-p", "-t", env.TMUX_PANE, "allow-passthrough", "all"], { stdout: "ignore", stderr: "ignore" });
}

// A Kitty graphics command, wrapped for tmux's passthrough when inside it.
export function kittyCommand(keys: Record<string, string | number>, payload = "", tmux = false): string {
  const cmd = `\x1b_G${Object.entries(keys).map(([k, v]) => `${k}=${v}`).join(",")}${payload ? `;${payload}` : ""}\x1b\\`;
  return tmux ? `\x1bPtmux;${cmd.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : cmd;
}

// Bytes to the terminal in order with the renderer's frames (its native session queues them), so a command is never
// cut by a frame; process.stdout when there's no session. Queued while the session's queue is full.
export function sessionWriter(renderer: CliRenderer): (s: string) => void {
  const session = (renderer as unknown as { nativeSession?: { write(b: Uint8Array): boolean } }).nativeSession;
  if (!session) return (s) => void process.stdout.write(s);
  const waiting: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    while (waiting.length) {
      let ok = false;
      try {
        ok = session.write(waiting[0]!);
      } catch {
        ok = true; // closing: drop it
      }
      if (!ok) {
        timer = setTimeout(flush, 15);
        return;
      }
      waiting.shift();
    }
  };
  const enc = new TextEncoder();
  return (s) => {
    waiting.push(enc.encode(s));
    if (!timer) flush();
  };
}

// The pictures sent to the terminal: each image once, under an id of its own; its placement resent when its size
// in cells changes.
export class KittyImages {
  private sent = new Map<NativeImage, { id: number; columns: number; rows: number }>();
  private next: number;

  constructor(
    private write: (s: string) => void,
    private tmux: boolean,
    firstId = 1 + Math.floor(Math.random() * 0xfff000),
  ) {
    // Ids under 2^24, so the colour carries all of it; random, so two programs in one terminal rarely share one.
    this.next = firstId;
  }

  // Sends `image` if it isn't yet and places it `columns` x `rows` cells; its id.
  show(image: NativeImage, columns: number, rows: number): number {
    columns = Math.min(KITTY_MOST, columns);
    rows = Math.min(KITTY_MOST, rows);
    let got = this.sent.get(image);
    if (!got) {
      got = { id: this.next, columns: 0, rows: 0 };
      this.next = this.next >= 0xfffffe ? 1 : this.next + 1;
      this.sent.set(image, got);
      this.send(got.id, image);
    }
    if (got.columns !== columns || got.rows !== rows) {
      this.write(kittyCommand({ a: "p", U: 1, i: got.id, p: 1, c: columns, r: rows, q: 2 }, "", this.tmux));
      got.columns = columns;
      got.rows = rows;
    }
    return got.id;
  }

  // Row `row` of image `id`'s placement, `columns` cells wide, as text.
  static row(id: number, row: number, columns: number): Seg {
    const high = DIACRITICS[(id >> 24) & 255]!;
    let text = "";
    for (let c = 0; c < Math.min(KITTY_MOST, columns); c++) text += PLACEHOLDER + DIACRITICS[row]! + DIACRITICS[c]! + high;
    return { text, fg: RGBA.fromInts((id >> 16) & 255, (id >> 8) & 255, id & 255, 255) };
  }

  // Frees the image in the terminal.
  forget(image: NativeImage): void {
    const got = this.sent.get(image);
    if (!got) return;
    this.write(kittyCommand({ a: "d", d: "I", i: got.id, q: 2 }, "", this.tmux));
    this.sent.delete(image);
  }

  dispose(): void {
    for (const image of [...this.sent.keys()]) this.forget(image);
  }

  // The image's pixels (RGBA, zlib-compressed), in chunks; q=2: no replies (they'd arrive as keys).
  private send(id: number, image: NativeImage): void {
    const raw = image.raw("rgba8");
    let pixels = raw.data;
    if (raw.stride !== raw.width * 4) {
      pixels = new Uint8Array(raw.width * raw.height * 4);
      for (let y = 0; y < raw.height; y++) pixels.set(raw.data.subarray(y * raw.stride, y * raw.stride + raw.width * 4), y * raw.width * 4);
    }
    const data = Buffer.from(deflateSync(pixels)).toString("base64");
    for (let at = 0; at < data.length || at === 0; at += CHUNK) {
      const more = at + CHUNK < data.length ? 1 : 0;
      const keys: Record<string, string | number> = at === 0 ? { a: "t", f: 32, o: "z", s: raw.width, v: raw.height, i: id, q: 2, m: more } : { q: 2, m: more };
      this.write(kittyCommand(keys, data.slice(at, at + CHUNK), this.tmux));
      if (!data.length) break;
    }
  }
}
