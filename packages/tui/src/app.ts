// The TUIs: what the bare `<alias>` opens (the main screen) and `<alias> snapshot`. The daemon is started first, the
// same way as `<alias> start`.
import { daemonClient, type DaemonClient, type MachineConfig } from "@factory/core";
import { initTheme } from "@factory/tui-kit";
import { type CliRenderer, createCliRenderer } from "@opentui/core";
import { mountScreen } from "./screen.ts";
import { mountSnapshots } from "./snapshots.ts";
import { isStale, start, stop } from "./service.ts";

type Mount = (renderer: CliRenderer, client: DaemonClient, quit: () => void) => () => void;

async function runScreen(config: MachineConfig, mount: Mount): Promise<number> {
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
  let unmount = () => {};
  const quit = () => {
    unmount();
    renderer.destroy();
  };
  const done = new Promise<number>((resolve) => renderer.on("destroy", () => resolve(0)));
  unmount = mount(renderer, client, quit);
  return done;
}

export const runTui = (config: MachineConfig) =>
  runScreen(config, (renderer, client, quit) => mountScreen(renderer, client, config, { cwd: process.cwd(), onQuit: quit }));

export const runSnapshots = (config: MachineConfig) =>
  runScreen(config, (renderer, client, quit) => mountSnapshots(renderer, client, config, { onQuit: quit }));
