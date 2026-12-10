// The TUI: what the bare `<alias>` opens. The daemon is started first, the same way as `<alias> start`.
import { daemonClient, type MachineConfig } from "@factory/core";
import { initTheme } from "@factory/tui-kit";
import { createCliRenderer } from "@opentui/core";
import { mountScreen } from "./screen.ts";
import { start } from "./service.ts";

export async function runTui(config: MachineConfig): Promise<number> {
  const client = daemonClient(config);
  if (!(await client.health())) {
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
  unmount = mountScreen(renderer, client, config, { cwd: process.cwd(), onQuit: quit });
  return done;
}
