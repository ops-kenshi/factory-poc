// The Status screen: what `<alias> status` prints, kept up to date. Is the daemon running, and each project's last sync.
import { type Health, type Project, statePaths, type SyncState } from "@factory/core";
import { type ActionId, Bar, dimSeg, keymap, keys, markSeg, Panel, pill, pillColor, plain, type Row, RowList, rowsOf, type Seg, shortDuration, styled, tildify, timeCell, theme } from "@factory/tui-kit";
import { BoxRenderable, TextRenderable } from "@opentui/core";
import { homedir } from "node:os";
import { isStale } from "./service.ts";
import type { Screen, ScreenContext } from "./shell.ts";

const POLL_MS = 3000;

export function mountStatus({ renderer, client, config, parent }: ScreenContext): Screen {
  const root = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", height: "100%" });
  const daemonP = new Panel(renderer, { name: "Daemon", box: { height: 7, flexShrink: 0 } });
  const daemonText = new TextRenderable(renderer, { content: "", paddingX: 1, wrapMode: "none" });
  daemonP.add(daemonText);
  const projectsP = new Panel(renderer, { name: "Projects", box: { flexGrow: 1 } });
  const list = new RowList(renderer);
  projectsP.add(list.node);
  projectsP.scrollsWith(list);
  projectsP.focused = true;
  list.focused = true;
  const bar = new Bar(renderer);
  root.add(daemonP.node);
  root.add(projectsP.node);
  root.add(bar.node);
  parent.add(root);

  // undefined: not asked yet; null: nothing answers.
  let health: Health | null | undefined;
  let note = "";

  const renderDaemon = () => {
    const row = (k: string, ...v: Seg[]): Seg[] => [dimSeg(k.padEnd(10)), ...v];
    const log = row("Log", { text: tildify(statePaths(config.home).log, homedir()) });
    if (health === undefined) daemonText.content = styled([dimSeg("Asking the daemon…")]);
    else if (!health) daemonText.content = styled(pill("Stopped", pillColor("failed")), [], row("Start it", { text: `${config.alias} start` }), log);
    else
      daemonText.content = styled(
        [...pill("Running", pillColor("done")), dimSeg(`  up ${shortDuration(Date.now() - health.startedAt)}`)],
        row("Process", { text: `pid ${health.pid}` }),
        row("Address", { text: client.url }),
        log,
        row("Code", isStale(health) ? { text: `older than this checkout: ${config.alias} restart loads the new code`, fg: theme.waiting } : { text: "same as this checkout" }),
      );
  };
  const renderBar = () => bar.set({ error: health === null ? "daemon not connected" : undefined, keys: keys([keymap.pair("move.down", "move.up"), "move"], [keymap.hint("app.search"), "search"], [keymap.hint("app.help"), "keys"], [keymap.hint("app.screens"), "screens"], [keymap.hint("app.quit"), "quit"]), state: note ? [plain(note)] : [] });

  const projectRow = (p: Project, s: SyncState): Row => {
    const base = { id: p.id, title: p.name };
    const at = s.lastFinishedAt;
    const time = at ? () => timeCell("finished", Date.now() - at) : timeCell("not-run");
    if (s.lastError) return { ...base, time, label: { text: `sync failed: ${s.lastError}`, fg: theme.failure }, mark: markSeg("failed") };
    if (at) return { ...base, time, label: { text: "synced" }, mark: markSeg("done") };
    return { ...base, time, label: { text: "first sync running" }, mark: (n) => markSeg("running", n) };
  };

  let loading = false;
  const load = async () => {
    if (loading) return;
    loading = true;
    try {
      health = await client.health();
      if (health) {
        const projects = await client.get<Project[]>("/projects");
        const syncs = await Promise.all(projects.map((p) => client.get<SyncState>(`/projects/${p.id}/sync`)));
        list.empty = `No project yet: the Factory screen adds one.`;
        list.setRows(projects.map((p, i) => projectRow(p, syncs[i]!)));
      } else {
        list.empty = "The daemon isn't running.";
        list.setRows([]);
      }
      note = "";
    } catch (err) {
      note = err instanceof Error ? err.message : String(err);
    } finally {
      loading = false;
    }
    renderDaemon();
    renderBar();
  };
  const timer = setInterval(() => {
    if (parent.visible) void load();
  }, POLL_MS);
  renderDaemon();
  renderBar();
  void load();

  const offKeys = keymap.onChange(renderBar);
  const act = (id: ActionId) => {
    const rows = rowsOf(id);
    if (rows !== null) list.move(rows);
  };

  return {
    mode: "plain",
    act,
    shown: () => void load(),
    unmount: () => {
      offKeys();
      clearInterval(timer);
      list.destroy();
    },
  };
}
