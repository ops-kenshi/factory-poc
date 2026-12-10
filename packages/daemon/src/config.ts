// Machine config: FACTORY_HOME (default ~/.factory), then <home>/config.json, then FACTORY_* env vars.
// Per-project choices live in the db's settings, not here.
import { TOKEN_SOURCES, type TokenSource } from "@factory/clickup";
import { existsSync, readFileSync } from "node:fs";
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

export function loadConfig(env: Record<string, string | undefined> = process.env): DaemonConfig {
  const home = env.FACTORY_HOME ?? join(homedir(), ".factory");
  const file = join(home, "config.json");
  const f: Partial<DaemonConfig> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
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
  db: join(home, "factory.db"),
  pid: join(home, "daemon.pid"),
  // The bearer secret clients send. Local only, mode 0600.
  auth: join(home, "daemon.token"),
});
