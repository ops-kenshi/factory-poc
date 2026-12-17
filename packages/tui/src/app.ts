// The TUI: the bare `<alias>` opens it on the main screen, `<alias> snapshot` on Snapshots. The daemon is started
// first, the same way as `<alias> start`.
import { daemonClient, type MachineConfig, readConfigFile } from "@factory/core";
import { askFullKeys, initTheme, keymap } from "@factory/tui-kit";
import { createCliRenderer } from "@opentui/core";
import { isStale, start, stop } from "./service.ts";
import { mountShell, type ScreenId } from "./shell.ts";

/** Opens the TUI on one of its screens (the main one by default). */
export async function runTui(config: MachineConfig, screen: ScreenId = "factory"): Promise<number> {
  const client = daemonClient(config);
  const health = await client.health();
  // A daemon left running from older code (it would answer "not found" to newer routes) is restarted. Runs in tmux
  // carry on; the new daemon picks them up.
  if (health && isStale(health)) {
    console.log(`The daemon (pid ${health.pid}) is running older code than this checkout: restarting it.\n`);
    if ((await stop(config)) || (await start(config))) return 1;
  } else if (!health) {
    const code = await start(config);
    if (code) return code;
  }
  const renderer = await createCliRenderer({ exitOnCtrlC: true });
  await initTheme(renderer);
  askFullKeys(renderer);
  keymap.load(readConfigFile().keys);
  let unmount = () => {};
  const quit = () => {
    unmount();
    renderer.destroy();
  };
  const done = new Promise<number>((resolve) => renderer.on("destroy", () => resolve(0)));
  unmount = mountShell(renderer, client, config, { cwd: process.cwd(), onQuit: quit, start: screen });
  return done;
}
