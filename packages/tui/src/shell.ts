// What holds the TUI's screens: the sidebar on the left, and the screen you're on beside it. ctrl+s opens the
// sidebar, j/k in it switch, and ctrl+s, enter or esc close it. ctrl+p opens search (palette.ts), and ? the
// screen's keys. Keypresses come here
// first, and reach a screen as actions (actions.ts; the keys above are the defaults). Each screen is mounted the first
// time you go to it, and kept (hidden) after, so it's as you left it when you come back.
import type { DaemonClient, MachineConfig } from "@factory/core";
import { type Action, type ActionId, ACTIONS, type HelpRow, Keys, Modals, type Mode, MODES, type Place, rowsOf, screenIcon, Sidebar } from "@factory/tui-kit";
import { BoxRenderable, type CliRenderer, type KeyEvent } from "@opentui/core";
import { mountKeyboard } from "./keyboard-screen.ts";
import { mountKnowledge } from "./knowledge-screen.ts";
import { mountLogs } from "./logs-screen.ts";
import { openPalette } from "./palette.ts";
import { mountScreen } from "./screen.ts";
import { mountSnapshots } from "./snapshots.ts";
import { mountStatus } from "./status-screen.ts";

/** What the screens share: the project you're on. */
export type Session = { projectId: string | null };

export type ScreenContext = {
  renderer: CliRenderer;
  client: DaemonClient;
  config: MachineConfig;
  /** The screen's own box. Not visible while another screen is shown. */
  parent: BoxRenderable;
  session: Session;
  cwd: string;
  quit: () => void;
};

export type Screen = {
  /** Whose keys work on it (actions.ts). */
  mode: Mode;
  /** The keys of its own that can't be changed, for the help. */
  fixed?: { keys: string[]; name: string }[];
  /** Does an action of its own, or moves. */
  act: (id: ActionId) => void;
  /** The presses that are no action (enter, tab), and every one while it's busy. */
  key?: (k: KeyEvent) => void;
  paste?: (text: string) => void;
  /** A popup is open, or something is typed: that has the keys, so ctrl+s and ctrl+p don't open theirs. */
  busy?: () => boolean;
  /** Shown again after another screen (not the first time, when it's mounted). */
  shown?: () => void;
  /** Goes to something a search found on it. Waits for the screen's data when it's still loading. */
  open?: (t: Target) => Promise<void>;
  /** Runs one of its commands, as its key does. */
  run?: (c: Command) => Promise<void>;
  unmount: () => void;
};

export type Target = { kind: "card" | "work" | "job" | "snapshot" | "knowledge"; id: string };
/** `work`: the work it's for. */
export type Command = { name: "sync" | "regroup" | "settings" | "add-project" | "go" | "cancel" | "retry" | "replan" | "attach" | "new-snapshot"; work?: string };

export type ScreenId = "factory" | "snapshots" | "knowledge" | "logs" | "status" | "keyboard";
export type ScreenDef = { id: ScreenId; name: string; mount: (c: ScreenContext) => Screen };

/** The sidebar, in order. */
export const SCREENS: ScreenDef[] = [
  { id: "factory", name: "Factory", mount: mountScreen },
  { id: "snapshots", name: "Snapshots", mount: mountSnapshots },
  { id: "knowledge", name: "Knowledge", mount: (c) => mountKnowledge(c) },
  { id: "logs", name: "Logs", mount: mountLogs },
  { id: "status", name: "Status", mount: mountStatus },
  { id: "keyboard", name: "Keyboard", mount: (c) => mountKeyboard(c) },
];

/** Mounts the sidebar and opens on `o.start`. Returns the unmount. */
export function mountShell(
  renderer: CliRenderer,
  client: DaemonClient,
  config: MachineConfig,
  o: { cwd: string; onQuit: () => void; start?: ScreenId; screens?: ScreenDef[] },
): () => void {
  const defs = o.screens ?? SCREENS;
  const session: Session = { projectId: null };
  const root = new BoxRenderable(renderer, { flexDirection: "row", width: "100%", height: "100%" });
  const sidebar = new Sidebar(renderer, defs.map((d) => ({ name: d.name, icon: screenIcon(d.id) })));
  root.add(sidebar.rail);
  root.add(sidebar.drawer);
  renderer.root.add(root);
  const modals = new Modals(renderer, root);

  const mounted = new Map<number, { box: BoxRenderable; screen: Screen }>();
  let active = -1;

  const go = (i: number) => {
    const def = defs[i];
    if (!def || i === active) return;
    const from = mounted.get(active);
    if (from) from.box.visible = false;
    active = i;
    sidebar.mark(i);
    const there = mounted.get(i);
    if (there) {
      there.box.visible = true;
      there.screen.shown?.();
      return;
    }
    const box = new BoxRenderable(renderer, { flexGrow: 1, flexBasis: 0, minWidth: 0, height: "100%" });
    root.add(box);
    mounted.set(i, { box, screen: def.mount({ renderer, client, config, parent: box, session, cwd: o.cwd, quit: o.onQuit }) });
  };

  const goTo = (id: ScreenId): Screen | undefined => {
    go(defs.findIndex((d) => d.id === id));
    return mounted.get(active)?.screen;
  };
  const search = () =>
    openPalette(modals, client, session, {
      screens: defs,
      go: (id) => void goTo(id),
      open: (t) => void goTo(t.kind === "snapshot" ? "snapshots" : t.kind === "knowledge" ? "knowledge" : "factory")?.open?.(t),
      run: (c) => void goTo(c.name === "new-snapshot" ? "snapshots" : "factory")?.run?.(c),
      project: (id) => {
        session.projectId = id;
        // The others aren't about one project: show it on the main screen.
        const on = defs[active]?.id;
        if (on === "factory" || on === "snapshots" || on === "knowledge") mounted.get(active)?.screen.shown?.();
        else goTo("factory");
      },
      quit: o.onQuit,
    });

  // The keys that work here: the screen's own, then the ones that work on every screen. Enter on one does it.
  const help = async () => {
    const screen = mounted.get(active)?.screen;
    if (!screen) return;
    const rows = (place: Place) => (ACTIONS as readonly Action[]).filter((a) => a.place === place).map((a): HelpRow => ({ id: a.id as ActionId, name: a.name, fixed: a.fixed }));
    const general: readonly Place[] = MODES.plain;
    const own = (MODES[screen.mode] as readonly Place[]).filter((p) => !general.includes(p)).flatMap(rows);
    const id = await modals.help("Keys", [
      { name: defs[active]!.name, rows: [...(screen.fixed ?? []), ...own] },
      { name: "General", rows: general.flatMap(rows) },
    ]);
    if (id && id !== "app.help") act(id);
  };

  const act = (id: ActionId) => {
    const screen = mounted.get(active)?.screen;
    if (sidebar.open) {
      // The screen switches as you move.
      const rows = rowsOf(id);
      if (id === "app.screens") sidebar.open = false;
      else if (rows !== null) go(Math.max(0, Math.min(defs.length - 1, active + rows)));
    } else if (id === "app.search") void search();
    else if (id === "app.help") void help();
    else if (id === "app.screens") sidebar.open = true;
    else if (id === "app.quit") o.onQuit();
    else screen?.act(id);
  };
  const keys = new Keys((id) => {
    if (!modals.open && !mounted.get(active)?.screen.busy?.()) act(id);
  });
  const onKey = (key: KeyEvent) => {
    key.preventDefault();
    if (modals.key(key)) return;
    const screen = mounted.get(active)?.screen;
    if (!sidebar.open && screen?.busy?.()) {
      keys.forget();
      return screen.key?.(key);
    }
    const id = keys.press(sidebar.open ? "plain" : (screen?.mode ?? "plain"), key);
    if (id === "waiting") return;
    if (id) act(id);
    else if (!sidebar.open) screen?.key?.(key);
    else if (key.name === "return" || key.name === "enter" || key.name === "escape") sidebar.open = false;
  };
  const onPaste = (e: { bytes: Uint8Array }) => {
    const text = new TextDecoder().decode(e.bytes);
    if (!modals.paste(text) && !sidebar.open) mounted.get(active)?.screen.paste?.(text);
  };
  renderer.keyInput.on("keypress", onKey);
  renderer.keyInput.on("paste", onPaste);

  const start = Math.max(0, defs.findIndex((d) => d.id === o.start));
  go(start);

  return () => {
    keys.forget();
    renderer.keyInput.off("keypress", onKey);
    renderer.keyInput.off("paste", onPaste);
    for (const { screen } of mounted.values()) screen.unmount();
  };
}
