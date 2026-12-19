// What holds the TUI's screens: the sidebar on the left, and the screen you're on beside it. ctrl+s opens the
// sidebar, j/k in it switch, and ctrl+s, enter or esc close it. ctrl+p opens search (palette.ts), and ? the
// screen's keys, and ctrl+i / ctrl+o go back and forward through where you've been (history.ts). Keypresses come here
// first, and reach a screen as actions (actions.ts; the keys above are the defaults). Each screen is mounted the first
// time you go to it, and kept (hidden) after, so it's as you left it when you come back. Above them, in amber, a row
// says what factory can't get past without you (GET /needs-you); ! goes there.
import type { DaemonClient, MachineConfig, NeedsYou, UsageLimits } from "@factory/core";
import { type Action, type ActionId, ACTIONS, Bar, cut, dimSeg, type HelpRow, keymap, Keys, Modals, type Mode, MODES, type Place, plain, rowsOf, screenIcon, type Seg, Sidebar, styled, theme } from "@factory/tui-kit";
import { BoxRenderable, type CliRenderer, type KeyEvent, TextRenderable } from "@opentui/core";
import { History } from "./history.ts";
import { mountKeyboard } from "./keyboard-screen.ts";
import { mountKnowledge } from "./knowledge-screen.ts";
import { mountLogs } from "./logs-screen.ts";
import { openPalette } from "./palette.ts";
import { mountScreen } from "./screen.ts";
import { mountSnapshots } from "./snapshots.ts";
import { mountStatus } from "./status-screen.ts";
import { usageSegs } from "./usage.ts";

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
  /** What you're looking at may have changed (history.ts): `jump` for a step at once (a reference, a panel key),
   * else a selection, a step once it rests. Ignored while the screen is hidden or being put back. */
  moved?: (jump?: boolean) => void;
  /** Whether ctrl+i / ctrl+o have somewhere to go, for the bar. */
  travel?: () => { back: boolean; forward: boolean };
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
  /** What you're looking at (`key`) and how (`state`), for back and forward. `blank`: nothing in particular yet. */
  place?: () => { key: string; state: unknown; blank?: boolean };
  /** Puts a place's `state` back. */
  restore?: (state: unknown) => Promise<void>;
  /** Shows a short note in its bar. */
  say?: (text: string) => void;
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
  const outer = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", height: "100%" });
  const banner = new TextRenderable(renderer, { content: "", height: 1, flexShrink: 0, paddingX: 1, wrapMode: "none", visible: false });
  const root = new BoxRenderable(renderer, { flexDirection: "row", width: "100%", flexGrow: 1, minHeight: 0 });
  outer.add(banner);
  outer.add(root);
  const sidebar = new Sidebar(renderer, defs.map((d) => ({ name: d.name, icon: screenIcon(d.id) })));
  root.add(sidebar.rail);
  root.add(sidebar.drawer);
  renderer.root.add(outer);
  const modals = new Modals(renderer, outer);

  const mounted = new Map<number, { box: BoxRenderable; screen: Screen }>();
  let active = -1;

  // Back and forward: one history for the whole TUI, in this process only.
  const history = new History();
  let restoring = false;
  const record = (jump: boolean) => {
    const screen = mounted.get(active)?.screen;
    if (restoring || !screen) return;
    const id = defs[active]!.id;
    const p = screen.place?.();
    history.moved({ screen: id, key: p ? `${id}|${p.key}` : id, state: p?.state ?? null, blank: p?.blank }, jump);
  };
  const travel = async (way: "back" | "forward") => {
    // Where you are now, as it is now (a step that's still resting is taken).
    record(false);
    const p = way === "back" ? history.goBack() : history.goForward();
    if (!p) return mounted.get(active)?.screen.say?.(`nothing to go ${way} to`);
    restoring = true;
    try {
      go(defs.findIndex((d) => d.id === p.screen), false);
      await mounted.get(active)?.screen.restore?.(p.state);
    } finally {
      restoring = false;
    }
  };

  // `jump`: a step in the history at once; false while moving through the sidebar (a step once it rests).
  const go = (i: number, jump = true) => {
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
    } else {
      const box = new BoxRenderable(renderer, { flexGrow: 1, flexBasis: 0, minWidth: 0, height: "100%" });
      root.add(box);
      const moved = (j = false) => void (active === i && record(j));
      const can = () => ({ back: history.back.length > 0, forward: history.forward.length > 0 });
      mounted.set(i, { box, screen: def.mount({ renderer, client, config, parent: box, session, cwd: o.cwd, quit: o.onQuit, moved, travel: can }) });
    }
    record(jump);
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
      else if (rows !== null) go(Math.max(0, Math.min(defs.length - 1, active + rows)), false);
    } else if (id === "app.search") void search();
    else if (id === "app.help") void help();
    else if (id === "app.screens") sidebar.open = true;
    else if (id === "app.quit") o.onQuit();
    else if (id === "app.back") void travel("back");
    else if (id === "app.forward") void travel("forward");
    else if (id === "app.needs-you") void attend();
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

  // What needs you: asked every few seconds, shown above every screen while there's any.
  let needs: NeedsYou[] = [];
  const line = (n: NeedsYou) => (n.kind === "stuck" ? `${n.title}: ${n.why.split("\n")[0]}` : `${n.title}${n.holds ? ` · holds WO-${n.holds}` : ""}`);
  const drawBanner = () => {
    banner.visible = needs.length > 0;
    if (!needs.length) return;
    const key = keymap.hint("app.needs-you");
    const segs: Seg[] = [
      { text: `▲ ${needs.length === 1 ? "1 thing needs" : `${needs.length} things need`} you  `, fg: theme.waiting, bold: true },
      { text: cut(plain(line(needs[0]!)), Math.max(10, renderer.width - 40)), fg: theme.waiting },
      ...(needs.length > 1 ? [dimSeg(`  +${needs.length - 1} more`)] : []),
      ...(key ? [dimSeg(`  ${key} go there`)] : []),
    ];
    banner.content = styled(segs);
  };
  const askNeeds = async () => {
    try {
      needs = await client.get<NeedsYou[]>("/needs-you");
    } catch {
      // Not reachable (the bar says so), or older than /needs-you.
      needs = [];
    }
    drawBanner();
  };
  // To the one thing, or a list of them to pick from: an approval opens in Knowledge's To review, a stuck work on
  // the main screen, where r retries and P plans it again.
  const attend = async () => {
    await askNeeds();
    if (!needs.length) return mounted.get(active)?.screen.say?.("nothing needs you");
    const n =
      needs.length === 1
        ? needs[0]!
        : await modals.pick(
            "Needs you",
            needs.map((x) => ({ label: plain(x.title), hint: plain(x.kind === "stuck" ? x.why.split("\n")[0]! : x.holds ? `holds WO-${x.holds}` : "waits for approval"), value: x })),
            { tone: "ask", detail: (i) => ({ title: plain(i.value.title), rows: plain(i.value.why).split("\n").slice(0, 8).map((l) => [{ text: l }]) }) },
          );
    if (!n) return;
    if (n.projectId) session.projectId = n.projectId;
    const screen = goTo(n.target.kind === "knowledge" ? "knowledge" : "factory");
    // Already on it: it picks up the project by itself only when shown again.
    screen?.shown?.();
    await screen?.open?.({ kind: n.target.kind, id: n.target.id });
  };
  void askNeeds();
  const needsTimer = setInterval(() => void askNeeds(), 5_000);
  const offNeedsKeys = keymap.onChange(drawBanner);

  // Claude's usage limits at the end of every bar: asked every minute, the time left counted down between.
  let usage: UsageLimits | null = null;
  const askUsage = async () => {
    try {
      usage = await client.get<UsageLimits>("/usage");
    } catch {
      // Not reachable, or older than /usage: the bar says nothing about it.
    }
    Bar.tail(usageSegs(usage));
  };
  void askUsage();
  const usageTimer = setInterval(() => void askUsage(), 60_000);

  return () => {
    clearInterval(usageTimer);
    clearInterval(needsTimer);
    offNeedsKeys();
    Bar.tail([]);
    history.dispose();
    keys.forget();
    renderer.keyInput.off("keypress", onKey);
    renderer.keyInput.off("paste", onPaste);
    for (const { screen } of mounted.values()) screen.unmount();
  };
}
