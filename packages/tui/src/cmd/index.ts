// `<alias> cmd <thing> <action> …`: read and change the running factory from the command line, for you or a Claude
// session working on factory. It goes through the daemon's API, so the same checks and events apply as from the TUI.
// Every change applies at once and nothing is asked.
//
// Exit codes: 0 done, 1 failed, 2 wrong arguments, 3 the daemon can't be reached.
import { DaemonError, daemonClient, type MachineConfig } from "@factory/core";
import { unreachable } from "../service.ts";
import { api, daemon, gh, project } from "./daemon.ts";
import { checkArgs, type Command, Ctx, type Env, Failed, parseArgs, type Thing, UsageError } from "./kit.ts";
import { knowledge, snapshot } from "./knowledge.ts";
import { settings } from "./settings.ts";
import { card, job, work } from "./work.ts";

const THINGS: Record<string, Thing> = { work, job, card, settings, knowledge, snapshot, project, daemon, gh };

const optionText = (o: string) => (o.endsWith("=") ? `[--${o.slice(0, -1)} …]` : `[--${o}]`);
const usageOf = (path: string, c: Command) => [path, c.args, ...(c.options ?? []).map(optionText)].filter(Boolean).join(" ");
const listing = (thing: string, t: Thing) => Object.entries(t).map(([action, c]) => `  ${usageOf(`${thing} ${action}`, c)}\n      ${c.says}`);

export function help(alias: string, thing?: string): string {
  const things = thing ? { [thing]: THINGS[thing]! } : THINGS;
  return [
    `${alias} cmd <thing> <action> …  · changes apply at once`,
    "",
    ...Object.entries(things).flatMap(([name, t]) => [...listing(name, t), ""]),
    ...(thing ? [] : [`  ${usageOf("api", api)}\n      ${api.says}`, ""]),
    "  --json prints the data · -p <name> picks the project · --body - reads stdin · an id can be just its end",
    "  Exit codes: 0 done · 1 failed · 2 wrong arguments · 3 the daemon can't be reached",
  ].join("\n");
}

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

// Cards are written by other people: nothing in them may steer the terminal.
const CONTROL = /\x1b\[[0-9;?]*[A-Za-z]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const clean = (s: string) => s.replace(CONTROL, "");

export async function runCmd(argv: string[], env: Env, io: Io): Promise<number> {
  const { alias } = env.config;
  const json = argv.includes("--json");
  const fail = (code: number, message: string) => {
    if (json) io.out(JSON.stringify({ error: message }));
    else io.err(clean(message));
    return code;
  };
  const [thing = "", ...rest] = argv;
  if (!thing || thing === "help" || thing === "--help" || thing === "-h") {
    io.out(help(alias));
    return 0;
  }
  const actions = Object.hasOwn(THINGS, thing) ? THINGS[thing]! : null;
  if (!actions && thing !== "api") return fail(2, `There's no "${thing}". It's one of: ${[...Object.keys(THINGS), "api"].join(", ")}`);
  const [action = "", ...more] = rest;
  if (actions && (!action || action === "help" || action === "--help" || action === "-h")) {
    io.out(help(alias, thing));
    return 0;
  }
  const command = actions ? (Object.hasOwn(actions, action) ? actions[action]! : null) : api;
  if (!command) return fail(2, `"${thing}" has no "${action}". It has: ${Object.keys(actions!).join(", ")}`);
  const usage = `${alias} cmd ${usageOf(actions ? `${thing} ${action}` : "api", command)}`;
  try {
    const args = parseArgs(actions ? more : rest, command.options);
    if (args.flags.has("help")) {
      io.out(`${usage}\n    ${command.says}`);
      return 0;
    }
    checkArgs(args.at, command.args);
    if (!(await env.client.health(3000))) return fail(3, unreachable(env.config));
    const r = await command.run(new Ctx(env, args));
    io.out(json ? JSON.stringify(r.data ?? null, null, 2) : clean(r.text));
    return r.code ?? 0;
  } catch (err) {
    if (err instanceof UsageError) return fail(2, `${err.message}\n  ${usage}`);
    if (err instanceof Failed || err instanceof DaemonError) return fail(1, err.message);
    if (err instanceof Error && err.name === "TimeoutError") return fail(1, "The daemon took too long to answer. It may still do it: check before trying again");
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}

/** The command as run from a terminal. */
export async function cmd(argv: string[], config: MachineConfig): Promise<number> {
  // Set in every run factory starts (agent/src/run-script.ts): what a run reads may be written by anyone.
  if (process.env.FACTORY_RUN) {
    console.error("A run factory started can't control factory");
    return 1;
  }
  const env: Env = { config, client: daemonClient(config), cwd: process.cwd(), stdin: () => Bun.stdin.text(), progress: (l) => console.error(l) };
  return runCmd(argv, env, { out: (t) => console.log(t), err: (t) => console.error(t) });
}
