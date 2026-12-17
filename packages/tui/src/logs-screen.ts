// The Logs screen: the daemon's log, as `<alias> logs -f` prints it. Read from its file, so it's there when the daemon
// isn't. It follows new lines until you scroll up, and again once you're back at the end.
import { statePaths } from "@factory/core";
import { type ActionId, Bar, dimSeg, keymap, keys, OutputLog, Panel, rowsOf, tildify } from "@factory/tui-kit";
import { BoxRenderable } from "@opentui/core";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import type { Screen, ScreenContext } from "./shell.ts";

const POLL_MS = 1000;
// How much of a long log is read at first, and at most how many of its lines.
const FIRST_BYTES = 128 * 1024;
const FIRST_LINES = 500;

export function mountLogs({ renderer, config, parent }: ScreenContext): Screen {
  const file = statePaths(config.home).log;
  const root = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", height: "100%" });
  const logP = new Panel(renderer, { name: "Daemon log", box: { flexGrow: 1 } });
  const log = new OutputLog(renderer);
  logP.add(log.node);
  logP.scrollsWith(log);
  logP.focused = true;
  const bar = new Bar(renderer);
  root.add(logP.node);
  root.add(bar.node);
  parent.add(root);

  // ---------- reading ----------
  // Read up to here; -1 before the first read.
  let at = -1;
  let rest = "";
  let decoder = new TextDecoder();
  let nothing = false;
  let reading = false;
  let note = "";

  const renderBar = () => bar.set({ keys: keys([keymap.pair("move.down", "move.up"), "scroll"], [keymap.pair("move.top", "move.bottom"), "top, end"], [keymap.hint("app.search"), "search"], [keymap.hint("app.help"), "keys"], [keymap.hint("app.screens"), "screens"], [keymap.hint("app.quit"), "quit"]), state: [tildify(file, homedir()), ...(note ? [note] : [])] });

  const say = (text: string) => {
    log.clear();
    log.line(dimSeg(text));
    nothing = true;
  };

  const read = async () => {
    if (reading) return;
    reading = true;
    try {
      const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      if (!size) {
        if (!nothing) say("No log yet: the daemon writes one once it has started.");
        at = -1;
        return;
      }
      // First read, or a log that was emptied or replaced: its end.
      const fresh = at < 0 || size < at;
      if (!fresh && size === at) return;
      const from = fresh ? Math.max(0, size - FIRST_BYTES) : at;
      if (fresh) {
        decoder = new TextDecoder();
        rest = "";
      }
      const bytes = await Bun.file(file).slice(from, size).bytes();
      at = from + bytes.length;
      // The last piece is a line still being written.
      const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      // Reading from the middle, the first line is cut.
      if (fresh && from > 0) lines.shift();
      if (fresh || nothing) log.clear();
      nothing = false;
      for (const l of fresh ? lines.slice(-FIRST_LINES) : lines) log.line(l);
      note = "";
    } catch (err) {
      note = err instanceof Error ? err.message : String(err);
    } finally {
      reading = false;
      renderBar();
    }
  };
  const timer = setInterval(() => {
    if (parent.visible) void read();
  }, POLL_MS);
  renderBar();
  void read();

  const offKeys = keymap.onChange(renderBar);
  const act = (id: ActionId) => {
    const rows = rowsOf(id);
    if (rows !== null) log.scrollBy(rows === Infinity ? log.node.scrollHeight : rows);
  };

  return {
    mode: "plain",
    act,
    shown: () => void read(),
    unmount: () => {
      offKeys();
      clearInterval(timer);
    },
  };
}
