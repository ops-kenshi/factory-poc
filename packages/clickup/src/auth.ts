// Where the ClickUp token comes from. v0 reads cards' keychain entry; a setting can switch to factory's own entry
// (e.g. for a bot account later) or to an env var. The token is never written to the db, logs or Claude's env.

export const TOKEN_SOURCES = ["cards-keychain", "factory-keychain", "env"] as const;
export type TokenSource = (typeof TOKEN_SOURCES)[number];

export const TOKEN_ENV = "FACTORY_CLICKUP_TOKEN";

const KEYCHAIN: Record<Exclude<TokenSource, "env">, { service: string; account: string }> = {
  "cards-keychain": { service: "cards", account: "clickup" },
  "factory-keychain": { service: "factory", account: "clickup" },
};

export class TokenError extends Error {}

// `security` in a new session (setsid): without a controlling terminal it can't prompt on /dev/tty. Same as cards.
async function security(args: string[], input?: string): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(["security", ...args], {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

export async function readToken(source: TokenSource): Promise<string> {
  if (source === "env") {
    const token = process.env[TOKEN_ENV]?.trim();
    if (!token) throw new TokenError(`${TOKEN_ENV} is not set`);
    return token;
  }
  const { service, account } = KEYCHAIN[source];
  const r = await security(["find-generic-password", "-s", service, "-a", account, "-w"]);
  const token = r.out.trim();
  if (r.code !== 0 || !token) {
    throw new TokenError(`No ClickUp token in the keychain (service "${service}", account "${account}")`);
  }
  return token;
}

// Stores a token in factory's own keychain entry. The secret goes in on stdin (asked twice by `security`), so it
// never shows in `ps`.
export async function storeToken(token: string): Promise<void> {
  const { service, account } = KEYCHAIN["factory-keychain"];
  const clean = cleanToken(token);
  const r = await security(["add-generic-password", "-U", "-s", service, "-a", account, "-w"], `${clean}\n${clean}\n`);
  if (r.code !== 0) throw new TokenError(`Could not store the token: ${r.err.trim() || `exit ${r.code}`}`);
}

// Strips whitespace and the bracketed-paste markers a terminal can leave around a pasted token.
export function cleanToken(token: string): string {
  return token.replace(/\x1b\[20[01]~/g, "").trim();
}
