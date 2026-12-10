// Machine config: FACTORY_HOME (default ~/.factory), then <home>/config.json, then FACTORY_* env vars.
// Per-project choices live in the db's settings, not here.
import { TOKEN_SOURCES, type TokenSource } from "@factory/clickup";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 7461;

export interface DaemonConfig {
  // State root: factory.db, daemon.pid, the daemon's auth file, runs/, works/.
  home: string;
  // Always on 127.0.0.1. 0 picks a free port (tests).
  port: number;
  // Where the ClickUp token is read from. Shared by all projects: it is your ClickUp account.
  tokenSource: TokenSource;
  // Each sync asks for changes since the cursor minus this, so clock skew can't drop a change.
  syncOverlapMs: number;
}

// The keys config.json can hold.
export type ConfigFile = Partial<Omit<DaemonConfig, "home">>;

export const homeDir = (env: Record<string, string | undefined> = process.env) => env.FACTORY_HOME ?? join(homedir(), ".factory");

export function readConfigFile(home: string): ConfigFile {
  const file = paths(home).config;
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

// Merges values into config.json, creating it (and the home dir, mode 0700) if needed. Keeps keys it doesn't set.
export function writeConfigFile(home: string, values: ConfigFile): ConfigFile {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const next = { ...readConfigFile(home), ...values };
  writeFileSync(paths(home).config, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): DaemonConfig {
  const home = homeDir(env);
  const f = readConfigFile(home);
  const tokenSource = (env.FACTORY_CLICKUP_TOKEN_SOURCE ?? f.tokenSource ?? "cards-keychain") as TokenSource;
  if (!TOKEN_SOURCES.includes(tokenSource)) {
    throw new Error(`tokenSource must be one of ${TOKEN_SOURCES.join(", ")}, not "${tokenSource}"`);
  }
  return {
    home,
    port: Number(env.FACTORY_PORT ?? f.port ?? DEFAULT_PORT),
    tokenSource,
    syncOverlapMs: Number(env.FACTORY_SYNC_OVERLAP_MS ?? f.syncOverlapMs ?? 5 * 60_000),
  };
}

export const paths = (home: string) => ({
  config: join(home, "config.json"),
  db: join(home, "factory.db"),
  pid: join(home, "daemon.pid"),
  // The bearer secret clients send. Local only, mode 0600.
  auth: join(home, "daemon.token"),
});
