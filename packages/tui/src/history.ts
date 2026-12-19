// Back and forward through what you looked at, like a browser's (docs/tui-theme.md "History"). One for the whole TUI,
// kept in memory by this process only: closing the TUI forgets it, and the daemon never sees it.
//
// A place is what you're looking at (`key`) and how (`state`: focus, tabs, cursor). Moving to another key is a new
// step: at once for a jump, after the cursor rests `restMs` for a selection (so j j j through a list is one step).
// Changing only how you look at the same thing updates the current place in place.

export type Place = {
  screen: string;
  key: string;
  state: unknown;
  /** Nothing in particular (no project, nothing selected): a step from it replaces it instead of keeping it. */
  blank?: boolean;
};

export class History {
  back: Place[] = [];
  forward: Place[] = [];
  current: Place | null = null;
  private pending: Place | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private o: { restMs?: number; cap?: number } = {}) {}

  /** You're at `p` now. `immediate`: a jump, a step at once; else a selection, a step once it rests. */
  moved(p: Place, immediate = false): void {
    if (!this.current || p.key === this.current.key) {
      // The same thing (or the first): how you look at it changed. A step on its way elsewhere is dropped.
      this.cancel();
      this.current = p;
      return;
    }
    if (immediate) return this.commit(p);
    this.cancel();
    this.pending = p;
    this.timer = setTimeout(() => this.flush(), this.o.restMs ?? 500);
  }

  /** A step that's still resting is taken now. */
  flush(): void {
    const p = this.pending;
    this.cancel();
    if (p && p.key !== this.current?.key) this.commit(p);
  }

  /** The place to go back to (it becomes the current one), or null when there's none. */
  goBack(): Place | null {
    return this.step("back");
  }

  /** The place to go forward to again, or null when there's none. */
  goForward(): Place | null {
    return this.step("forward");
  }

  dispose(): void {
    this.cancel();
  }

  private step(way: "back" | "forward"): Place | null {
    // A resting step first (it replaces the forward stack: read the stacks after it).
    this.flush();
    const p = this[way].pop();
    if (!p) return null;
    if (this.current) this.push(way === "back" ? this.forward : this.back, this.current);
    this.current = p;
    return p;
  }

  private commit(p: Place): void {
    this.cancel();
    if (this.current && !this.current.blank) this.push(this.back, this.current);
    this.current = p;
    this.forward = [];
  }

  private push(stack: Place[], p: Place): void {
    stack.push(p);
    const cap = this.o.cap ?? 200;
    if (stack.length > cap) stack.splice(0, stack.length - cap);
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
  }
}
