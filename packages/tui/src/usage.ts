// Claude's usage limits at the end of every bar: `[29% 3hrs 2mins] 18% 5 days 21hrs`, the 5-hour window in brackets,
// then the weekly one, each how much is used and the time until it starts again (as the Claude Code status line).
import type { UsageLimits, UsageWindow } from "@factory/core";
import { dimSeg, type Seg, theme } from "@factory/tui-kit";

// The share used, evenly over 0-100: green, blue, yellow, orange, red.
export const usedColor = (used: number) => [theme.focus, theme.blue, theme.yellow, theme.pending, theme.failure][Math.min(4, Math.max(0, Math.floor(used / 20)))]!;

const plural = (n: number, one: string, many = `${one}s`) => `${n}${one === "day" ? " " : ""}${n === 1 ? one : many}`;

/** Time until a reset: `4hrs 2mins`, `45mins`, `2 days 4hrs`. */
export function timeLeft(ms: number): string {
  const mins = Math.max(0, Math.ceil(ms / 60_000));
  const [d, h, m] = [Math.floor(mins / 1440), Math.floor((mins % 1440) / 60), mins % 60];
  const out: string[] = [];
  if (d) out.push(plural(d, "day"));
  if (h) out.push(plural(h, "hr"));
  if (!d && (m || !h)) out.push(plural(m, "min"));
  return out.join(" ");
}

// One window. Past its reset what was seen no longer holds: `reset` until a run reports it again.
const windowSegs = (w: UsageWindow, now: number): Seg[] => {
  if (w.resetsAt <= now) return [dimSeg("reset")];
  const used = Math.round(w.used);
  return [{ text: `${used}%`, fg: usedColor(used) }, dimSeg(` ${timeLeft(w.resetsAt - now)}`)];
};

/** The bar's tail; nothing when no run has reported the limits (or the daemon is older than them). */
export function usageSegs(u: UsageLimits | null, now = Date.now()): Seg[] {
  if (!u || (!u.fiveHour && !u.sevenDay)) return [];
  const out: Seg[] = [];
  if (u.fiveHour) out.push(dimSeg("["), ...windowSegs(u.fiveHour, now), dimSeg("]"));
  if (u.sevenDay) out.push(...(out.length ? [{ text: " " }] : []), ...windowSegs(u.sevenDay, now));
  return out;
}
