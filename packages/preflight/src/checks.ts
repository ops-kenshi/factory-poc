// What factory needs on this machine, as a list of checks for `just preflight`.
// Requirements are installed by preflight.sh; this only reports them. Credentials can be fixed by answering its questions.
// Add new checks to CHECKS.
import { cleanToken, connect, readToken, TokenError, storeToken } from "@factory/clickup";
import {
  CLAUDE_TOKEN_VAR,
  configPath,
  DEFAULT_PORT,
  envFilePath,
  homeDir,
  loadConfig,
  readEnvFile,
  type TokenSource,
  writeConfigFile,
  writeEnvVar,
} from "@factory/core";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { aliasStatus, binDir, PATH_HINT } from "./alias.ts";

export type Status = "ok" | "fixed" | "fail";

export interface Outcome {
  status: Status;
  detail: string;
  // What to do about a failure.
  hint?: string;
}

// How preflight can fix a check: run an interactive command in the terminal, ask for the ClickUp or Claude token,
// or ask for the command's name.
export type Fix =
  | { kind: "run"; label: string; argv: string[] }
  | { kind: "clickup-token"; label: string }
  | { kind: "claude-token"; label: string }
  | { kind: "alias"; label: string };

export interface Check {
  id: string;
  group: "requirements" | "credentials";
  name: string;
  run: () => Promise<Outcome>;
  fix?: Fix;
}

const ok = (detail: string): Outcome => ({ status: "ok", detail });
const fixed = (detail: string): Outcome => ({ status: "fixed", detail });
const fail = (detail: string, hint?: string): Outcome => ({ status: "fail", detail, hint });

const INSTALL = "sh packages/preflight/preflight.sh installs it";

async function sh(cmd: string[]): Promise<{ code: number; out: string }> {
  try {
    const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out: (out.trim() || err.trim()).split("\n")[0] ?? "" };
  } catch {
    return { code: 127, out: "" };
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

// A command-line tool that must be on PATH; the detail is the first line of its version output.
const tool = (id: string, name: string, cmd: string[]): Check => ({
  id,
  group: "requirements",
  name,
  run: async () => {
    const r = await sh(cmd);
    return r.code === 0 ? ok(r.out) : fail(`${cmd[0]} not found`, INSTALL);
  },
});

const SOURCE_NAME: Record<TokenSource, string> = {
  "cards-keychain": "cards' keychain entry",
  "factory-keychain": "factory's keychain entry",
};

// Checks a pasted token against ClickUp, then keeps it in factory's keychain entry and reads it from there.
export async function saveClickUpToken(raw: string): Promise<Outcome> {
  const token = cleanToken(raw);
  if (!token) throw new Error("No token given");
  const teams = await connect(token).hierarchy.teams();
  await storeToken(token);
  writeConfigFile({ tokenSource: "factory-keychain" });
  return fixed(`stored in ${SOURCE_NAME["factory-keychain"]} · sees ${teams.length} workspace(s)`);
}

// factory's own checkout, where its .env is.
export const FACTORY_ROOT = resolve(import.meta.dir, "../../..");

// Keeps the token `claude setup-token` printed in factory's .env, for the run containers to sign in with.
export function saveClaudeToken(raw: string, root = FACTORY_ROOT): Outcome {
  const token = cleanToken(raw);
  if (!token) throw new Error("No token given");
  if (/\s/.test(token)) throw new Error("A token has no spaces in it: paste only the token");
  writeEnvVar(envFilePath(root), CLAUDE_TOKEN_VAR, token);
  return fixed(`stored in ${envFilePath(root)} (mode 600)`);
}

export const CHECKS: Check[] = [
  {
    id: "macos",
    group: "requirements",
    name: "macOS",
    run: async () => (process.platform === "darwin" ? ok("keychain available") : fail(process.platform, "factory v0 runs on macOS")),
  },
  {
    id: "bun",
    group: "requirements",
    name: "bun",
    run: async () => {
      const [major = 0, minor = 0] = Bun.version.split(".").map(Number);
      return major > 1 || (major === 1 && minor >= 3) ? ok(Bun.version) : fail(`${Bun.version}, needs 1.3 or newer`, "brew upgrade bun");
    },
  },
  tool("git", "git", ["git", "--version"]),
  tool("just", "just", ["just", "--version"]),
  tool("tmux", "tmux", ["tmux", "-V"]),
  tool("gh", "GitHub CLI", ["gh", "--version"]),
  tool("claude", "Claude Code", ["claude", "--version"]),
  {
    id: "config",
    group: "requirements",
    name: "config",
    run: async () => {
      const file = configPath();
      mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
      try {
        // Also moves an old ~/.factory/config.json here.
        loadConfig();
      } catch (err) {
        return fail(`${file}: ${message(err)}`, `fix or delete ${file}`);
      }
      if (existsSync(file)) return ok(file);
      writeConfigFile({ port: DEFAULT_PORT, tokenSource: "cards-keychain" });
      return fixed(`created ${file}`);
    },
  },
  {
    id: "alias",
    group: "requirements",
    name: "command",
    fix: { kind: "alias", label: "name and install the command" },
    run: async () => {
      const s = aliasStatus();
      if (!s.installed) return fail(`no ${s.alias} command in ${binDir()} yet`, "preflight asks for its name");
      if (!s.pointsHere) return fail(`${s.alias} runs another checkout (${s.target})`, "point it at this one");
      if (!s.onPath) return fail(`${s.alias} is installed, but ${binDir()} isn't on your PATH`, PATH_HINT);
      return ok(`${s.alias} → ${s.path}`);
    },
  },
  {
    id: "clickup",
    group: "credentials",
    name: "ClickUp",
    fix: { kind: "clickup-token", label: "paste a token" },
    run: async () => {
      const source = loadConfig().tokenSource;
      let token: string;
      try {
        token = await readToken(source);
      } catch (err) {
        if (err instanceof TokenError) return fail(`no token in ${SOURCE_NAME[source]}`, "enter pastes one (ClickUp → Settings → Apps → API Token)");
        throw err;
      }
      try {
        const teams = await connect(token).hierarchy.teams();
        return ok(`from ${SOURCE_NAME[source]} · sees ${teams.length} workspace(s)`);
      } catch (err) {
        return fail(`ClickUp refused the token in ${SOURCE_NAME[source]}: ${message(err)}`, "enter pastes a new one");
      }
    },
  },
  {
    id: "github",
    group: "credentials",
    name: "GitHub",
    fix: { kind: "run", label: "gh auth login", argv: ["gh", "auth", "login"] },
    run: async () => {
      const r = await sh(["gh", "api", "user", "--jq", ".login"]);
      if (r.code === 127) return fail("gh not found", INSTALL);
      return r.code === 0 ? ok(`logged in as ${r.out}`) : fail("not logged in", "enter runs gh auth login");
    },
  },
  {
    id: "claude-token",
    group: "credentials",
    name: "Claude token",
    fix: { kind: "claude-token", label: "paste a token" },
    run: async () => {
      const file = envFilePath(FACTORY_ROOT);
      return readEnvFile(file)[CLAUDE_TOKEN_VAR]
        ? ok(`${CLAUDE_TOKEN_VAR} in ${file}`)
        : fail(`no ${CLAUDE_TOKEN_VAR} in ${file}`, "run `claude setup-token` in another terminal, then enter pastes what it prints");
    },
  },
  {
    id: "claude-login",
    group: "credentials",
    name: "Claude",
    fix: { kind: "run", label: "claude auth login", argv: ["claude", "auth", "login"] },
    run: async () => {
      try {
        const p = Bun.spawn(["claude", "auth", "status", "--json"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
        const status = JSON.parse(await new Response(p.stdout).text()) as { loggedIn?: boolean; authMethod?: string };
        await p.exited;
        return status.loggedIn ? ok(`logged in${status.authMethod ? ` (${status.authMethod})` : ""}`) : fail("not logged in", "enter runs claude auth login");
      } catch {
        return fail("could not read `claude auth status`", INSTALL);
      }
    },
  },
];

// Runs one check; a check that throws is a failure.
export async function runCheck(check: Check): Promise<Outcome> {
  try {
    return await check.run();
  } catch (err) {
    return fail(message(err));
  }
}
