// factory's .env, in its own checkout (git-ignored, mode 0600): the secrets setup asks for that aren't in the keychain.
// Today that's the Claude token the run containers sign in with. Only the daemon reads it, and it hands the value to
// `docker` alone, never to the db, the logs or an argv.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The .env key holding what `claude setup-token` prints, a long-lived token for Claude Code to sign in with. A run
// container gets it as CLAUDE_CODE_OAUTH_TOKEN, the name Claude Code reads.
export const CLAUDE_TOKEN_VAR = "CLAUDE_TOKEN";
export const CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

export const envFilePath = (repo: string) => join(repo, ".env");

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

// A .env's values: KEY=value lines, quotes around a value dropped, comments and blank lines skipped.
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(LINE);
    if (!m) continue;
    const raw = m[2]!.trim();
    out[m[1]!] = /^(["']).*\1$/.test(raw) ? raw.slice(1, -1) : raw;
  }
  return out;
}

export const readEnvFile = (file: string): Record<string, string> => (existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {});

// Sets one key in the file, keeping its other lines as they are; creates it (0600) when there's none.
export function writeEnvVar(file: string, key: string, value: string): void {
  if (/[\n\r]/.test(value)) throw new Error(`${key} can't hold a line break`);
  const text = existsSync(file) ? readFileSync(file, "utf8").replace(/\n+$/, "") : "";
  const lines = text ? text.split("\n") : [];
  const at = lines.findIndex((l) => l.match(LINE)?.[1] === key);
  const line = `${key}=${value}`;
  if (at >= 0) lines[at] = line;
  else lines.push(line);
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}
