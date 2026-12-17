// The factory command (installed as ~/.local/bin/<alias> by preflight or `just set-alias`).
//
//   <alias> start           start the daemon in the background, then return (like `colima start`)
//   <alias> stop            stop it
//   <alias> restart
//   <alias> status          is it running, and each project's last sync
//   <alias> logs [-f]       the daemon's log
//   <alias> snapshot        the TUI, on its Snapshots screen: what factory changed on ClickUp, with snapshots to restore
//   <alias> cmd …           read and change the running factory (cmd/index.ts); alone, it lists what it can do
//   <alias>                 the TUI (starts the daemon first if it isn't running)
import { loadConfig } from "@factory/core";
import { runTui } from "./app.ts";
import { cmd } from "./cmd/index.ts";
import { BOLD, DIM, logs, start, status, stop } from "./service.ts";

const config = loadConfig();
const [command = "", ...rest] = process.argv.slice(2);

const usage = () =>
  console.log(
    [
      `${BOLD(config.alias)} ${DIM("· the software factory")}`,
      "",
      `  ${config.alias}              open the TUI (starts the daemon if needed)`,
      `  ${config.alias} start        start the daemon in the background`,
      `  ${config.alias} stop         stop it`,
      `  ${config.alias} restart      stop, then start`,
      `  ${config.alias} status       is it running; each project's last sync`,
      `  ${config.alias} logs [-f]    the daemon's log (-f follows it)`,
      `  ${config.alias} snapshot     what factory changed on ClickUp; tag snapshots and restore them`,
      `  ${config.alias} cmd …        read and change the running factory, e.g. \`${config.alias} cmd work run all\``,
      "",
      DIM("  Rename the command with `just set-alias <name>`; check the machine with `just preflight`."),
    ].join("\n"),
  );

let code = 0;
switch (command) {
  case "start":
    code = await start(config);
    break;
  case "stop":
    code = await stop(config);
    break;
  case "restart":
    code = (await stop(config)) || (await start(config));
    break;
  case "status":
    code = await status(config);
    break;
  case "logs":
    code = logs(config, rest.includes("-f") || rest.includes("--follow"));
    break;
  case "cmd":
    code = await cmd(rest, config);
    break;
  case "":
    code = await runTui(config);
    break;
  case "snapshot":
  case "snapshots":
    code = await runTui(config, "snapshots");
    break;
  case "help":
  case "-h":
  case "--help":
    usage();
    break;
  default:
    console.error(`unknown command "${command}"\n`);
    usage();
    code = 2;
}
process.exit(code);
