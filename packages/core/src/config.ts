// Machine config, shared by the CLI, the daemon and preflight. One file per user, wherever the repo is cloned:
//
//   ~/.config/factory/config.json   (or $XDG_CONFIG_HOME/factory)   alias, repo, port, token source
//   ~/.factory/                      (FACTORY_HOME)                  state: factory.db, daemon.pid, daemon.log, runs
//
// FACTORY_* env vars override the file (FACTORY_CONFIG_DIR, FACTORY_HOME, FACTORY_PORT, ...), mainly for tests.
// Per-project choices live in the db's settings, not here.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 7461;
export const DEFAULT_ALIAS = "factory";

// Where the ClickUp token is read from: always the macOS keychain.
export const TOKEN_SOURCES = ["cards-keychain", "factory-keychain"] as const;
export type TokenSource = (typeof TOKEN_SOURCES)[number];

export interface MachineConfig {
  // State root: factory.db, daemon.pid, daemon.log, the daemon's auth file, runs/, works/.
  home: string;
  // The command name the CLI is installed as (~/.local/bin/<alias>).
  alias: string;
  // The checkout the command runs. Set by preflight / set-alias.
  repo: string | null;
  // The daemon's port, always on 127.0.0.1. 0 picks a free port (tests).
  port: number;
  // Where the ClickUp token is read from. Shared by all projects: it is your ClickUp account.
  tokenSource: TokenSource;
  // Each sync asks for changes since the cursor minus this, so clock skew can't drop a change.
  syncOverlapMs: number;
}

// The keys config.json can hold.
export type ConfigFile = Partial<Omit<MachineConfig, "home">> & {
  // The TUI's keys that were changed, by action (packages/tui-kit/src/actions.ts). Only the TUI reads them.
  keys?: Record<string, string[]>;
};

type Env = Record<string, string | undefined>;

export const configDir = (env: Env = process.env) =>
  env.FACTORY_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "factory");
export const configPath = (env: Env = process.env) => join(configDir(env), "config.json");
export const homeDir = (env: Env = process.env) => env.FACTORY_HOME ?? join(homedir(), ".factory");

export const statePaths = (home: string) => ({
  db: join(home, "factory.db"),
  pid: join(home, "daemon.pid"),
  log: join(home, "daemon.log"),
  // The bearer secret clients send. Local only, mode 0600.
  auth: join(home, "daemon.token"),
  // This machine's stable id: who holds a job's lease, so a restarted daemon takes back its own runs.
  machineId: join(home, "machine-id"),
  // One folder per agent run (prompt, run script, events, exit code).
  runs: join(home, "runs"),
  // Per work and revision, what its stages write (plan, summaries); outside the repo so it's never committed.
  works: join(home, "works"),
  // What a clone into a folder with things in it moved aside, one folder per clone.
  cleared: join(home, "cleared"),
  // Copies of the db, made before new code is loaded.
  backups: join(home, "backups"),
  // GitHub, for what gh can't do (uploading a PR's images): a browser profile signed into it (mode 0700), the links of
  // images already uploaded, and what a failed upload's page had.
  browser: join(home, "gh", "browser-profile"),
  uploads: join(home, "gh", "uploads.json"),
  uploadDebug: join(home, "gh", "upload-debug"),
});

export function readConfigFile(env: Env = process.env): ConfigFile {
  const file = configPath(env);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

// Merges values into config.json, creating it if needed. Keeps keys it doesn't set.
export function writeConfigFile(values: ConfigFile, env: Env = process.env): ConfigFile {
  mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  const next = { ...readConfigFile(env), ...values };
  writeFileSync(configPath(env), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// Before ~/.config/factory existed, machine config lived in <home>/config.json. Moves it once.
export function migrateLegacyConfig(env: Env = process.env): boolean {
  const legacy = join(homeDir(env), "config.json");
  if (!existsSync(legacy) || existsSync(configPath(env))) return false;
  writeConfigFile(JSON.parse(readFileSync(legacy, "utf8")), env);
  rmSync(legacy);
  return true;
}

export function loadConfig(env: Env = process.env): MachineConfig {
  migrateLegacyConfig(env);
  const f = readConfigFile(env);
  const tokenSource = (env.FACTORY_CLICKUP_TOKEN_SOURCE ?? f.tokenSource ?? "cards-keychain") as TokenSource;
  if (!TOKEN_SOURCES.includes(tokenSource)) {
    throw new Error(`tokenSource must be one of ${TOKEN_SOURCES.join(", ")}, not "${tokenSource}"`);
  }
  return {
    home: homeDir(env),
    alias: f.alias ?? DEFAULT_ALIAS,
    repo: f.repo ?? null,
    port: Number(env.FACTORY_PORT ?? f.port ?? DEFAULT_PORT),
    tokenSource,
    syncOverlapMs: Number(env.FACTORY_SYNC_OVERLAP_MS ?? f.syncOverlapMs ?? 5 * 60_000),
  };
}
