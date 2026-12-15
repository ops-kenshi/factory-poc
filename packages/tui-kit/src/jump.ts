// Vim's jumps in a list: `gg` to the top, `G` to the bottom, ctrl-d / ctrl-u five rows down / up.
import type { KeyEvent } from "@opentui/core";

// How long a first `g` waits for the second.
export const GG_MS = 400;
// Rows ctrl-d / ctrl-u move.
export const JUMP_ROWS = 5;

export class Jumps {
  private firstG = 0;

  /** How far a key moves the cursor (-Infinity for `gg`, Infinity for `G`, ±JUMP_ROWS for ctrl-d/u), "g" for a first
   * `g` (a second within GG_MS makes `gg`), or null for any other key (which also forgets a first `g`). */
  of(k: KeyEvent): number | "g" | null {
    const now = Date.now();
    if (!k.ctrl && !k.meta && k.sequence === "g") {
      if (now - this.firstG < GG_MS) {
        this.firstG = 0;
        return -Infinity;
      }
      this.firstG = now;
      return "g";
    }
    this.firstG = 0;
    if (!k.ctrl && !k.meta && (k.sequence === "G" || (k.shift && k.name === "g"))) return Infinity;
    if (k.ctrl && k.name === "d") return JUMP_ROWS;
    if (k.ctrl && k.name === "u") return -JUMP_ROWS;
    return null;
  }
}
