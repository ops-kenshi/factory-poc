// The one palette (docs/tui-theme.md "Palette"). Screens take every colour from `theme`, never a hex of their own.
// Text uses the terminal's own default foreground, so it follows the terminal's theme. Shades that depend on the
// background (dim text, the quiet cursor, borders at rest) are mixed from the terminal's real colours, asked once
// at startup with initTheme(); a terminal that doesn't answer gets a dark or light guess.
import { type CliRenderer, RGBA } from "@opentui/core";

const hex = (h: string) => RGBA.fromHex(h);

/** Mixes `a` toward `b`: t = 0 gives a, t = 1 gives b. */
export function mix(a: RGBA, b: RGBA, t: number): RGBA {
  const [ar, ag, ab] = a.toInts();
  const [br, bg, bb] = b.toInts();
  return RGBA.fromInts(Math.round(ar + (br - ar) * t), Math.round(ag + (bg - ag) * t), Math.round(ab + (bb - ab) * t), 255);
}

export type Theme = {
  /** The terminal's default foreground, as the terminal draws it (follows its theme). */
  fg: RGBA;
  /** Best guess of the terminal's real colours, for mixing shades. */
  fgRgb: RGBA;
  bgRgb: RGBA;
  /** No background: the terminal's own shows through. */
  none: RGBA;
  /** The terminal's default background, drawn as the terminal's own (for cells that must cover what's under). */
  bg: RGBA;
  dim: RGBA;
  border: RGBA;
  quiet: RGBA; // the cursor row in a focused list: foreground at 14%
  quieter: RGBA; // the cursor row in an unfocused list: 6%
  focus: RGBA;
  focusDim: RGBA; // an unfocused panel's scroll thumb
  waiting: RGBA;
  failure: RGBA;
  blocked: RGBA;
  running: RGBA;
  pending: RGBA;
  gone: RGBA;
  cyan: RGBA;
  yellow: RGBA;
  blue: RGBA;
  lime: RGBA;
  black: RGBA;
  /** A split bar's parts (meter.ts), in order: told apart by hue, not state. The one place colour isn't a state. */
  series: RGBA[];
  /** The pill's rounded ends need a Nerd Font. Off on Windows until it's verified there (docs/tui-theme.md). */
  nerdFont: boolean;
};

function build(fgRgb: RGBA, bgRgb: RGBA): Theme {
  const focus = hex("#4ebf71");
  return {
    fg: RGBA.defaultForeground(),
    fgRgb,
    bgRgb,
    none: RGBA.fromValues(0, 0, 0, 0),
    bg: RGBA.defaultBackground(),
    dim: mix(fgRgb, bgRgb, 0.45),
    border: mix(fgRgb, bgRgb, 0.6),
    quiet: mix(bgRgb, fgRgb, 0.14),
    quieter: mix(bgRgb, fgRgb, 0.06),
    focus,
    focusDim: mix(focus, bgRgb, 0.55),
    waiting: hex("#ffb000"),
    failure: hex("#e5534b"),
    blocked: hex("#9e4a4a"),
    running: hex("#3b82f6"),
    pending: hex("#ff8c00"),
    gone: hex("#6b6b6b"),
    cyan: hex("#22b8cf"),
    yellow: hex("#e5c07b"),
    blue: hex("#3b82f6"),
    lime: hex("#a3e635"),
    black: hex("#000000"),
    series: ["#3b82f6", "#e3b341", "#a371f7", "#22b8cf", "#db61a2", "#4ebf71", "#ff8c00", "#8b949e"].map(hex),
    nerdFont: process.platform !== "win32",
  };
}

const DARK: [string, string] = ["#d4d4d4", "#1e1e1e"];
const LIGHT: [string, string] = ["#2e2e2e", "#fafafa"];

/** The live palette. Starts as the dark guess; initTheme() replaces it with the terminal's real colours. */
export const theme: Theme = build(hex(DARK[0]), hex(DARK[1]));

/** Asks the terminal for its colours (OSC 10/11), then its light/dark mode, and rebuilds the palette. Call it
 * before mounting a screen. Never throws; gives up after `timeoutMs`. */
export async function initTheme(renderer: CliRenderer, timeoutMs = 300): Promise<"palette" | "mode" | "guess"> {
  let fg: string | null = null;
  let bg: string | null = null;
  try {
    const p = await Promise.race([renderer.getPalette({ timeout: timeoutMs }), new Promise<null>((r) => setTimeout(() => r(null), timeoutMs + 50))]);
    fg = p?.defaultForeground ?? null;
    bg = p?.defaultBackground ?? null;
  } catch {
    // no answer: fall through
  }
  let source: "palette" | "mode" | "guess" = "palette";
  if (!fg || !bg) {
    let mode: "dark" | "light" | null = null;
    try {
      mode = renderer.themeMode ?? (await renderer.waitForThemeMode(timeoutMs));
    } catch {
      mode = null;
    }
    const [f, b] = mode === "light" ? LIGHT : DARK;
    fg ??= f;
    bg ??= b;
    source = mode ? "mode" : "guess";
  }
  Object.assign(theme, build(hex(fg), hex(bg)));
  return source;
}
