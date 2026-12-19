// Claude's usage limits (the 5-hour and weekly windows), from the `rate_limit_event` lines Claude writes into a run's
// events.jsonl. Only what the factory's own runs saw: they're as new as its newest run that reported them.
import type { UsageLimits, UsageWindow } from "@factory/core";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

type Windows = Omit<UsageLimits, "seenAt">;

const windowOf = (w: unknown): UsageWindow | null => {
  const x = w as { utilization?: unknown; resetsAt?: unknown } | null;
  if (typeof x?.utilization !== "number" || typeof x.resetsAt !== "number") return null;
  return { used: Math.round(x.utilization * 1000) / 10, resetsAt: x.resetsAt * 1000 };
};

/** The last rate_limit_event in a run's events, or null when it has none. */
export function limitsIn(text: string): Windows | null {
  const lines = text.trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes('"rate_limit_event"')) continue;
    let j: { type?: string; rate_limit_info?: { unifiedWindows?: Record<string, unknown> } };
    try {
      j = JSON.parse(lines[i]!);
    } catch {
      continue;
    }
    const w = j.type === "rate_limit_event" ? j.rate_limit_info?.unifiedWindows : undefined;
    if (!w) continue;
    const got = { fiveHour: windowOf(w.five_hour), sevenDay: windowOf(w.seven_day) };
    if (got.fiveHour || got.sevenDay) return got;
  }
  return null;
}

/** Reads runs' events, newest run first, keeping what each file said until it changes. */
export function usageReader() {
  const seen = new Map<string, { mtime: number; got: Windows | null }>();
  return (runs: { dir: string; startedAt: number }[]): UsageLimits => {
    for (const r of runs) {
      const file = join(r.dir, "events.jsonl");
      if (!r.dir || !existsSync(file)) continue;
      const mtime = statSync(file).mtimeMs;
      let known = seen.get(file);
      if (known?.mtime !== mtime) seen.set(file, (known = { mtime, got: limitsIn(readFileSync(file, "utf8")) }));
      if (known.got) return { ...known.got, seenAt: r.startedAt };
    }
    return { fiveHour: null, sevenDay: null, seenAt: null };
  };
}
