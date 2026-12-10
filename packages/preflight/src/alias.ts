// The command factory is run by: a small shim at ~/.local/bin/<alias> that runs this checkout's CLI. The alias and
// the checkout are kept in ~/.config/factory/config.json, so there is one command per user wherever the repo is.
import { loadConfig, writeConfigFile } from "@factory/core";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

// The first line after the shebang; only files carrying it are replaced or removed.
const MARKER = "# factory-cli-shim";

export const REPO = resolve(import.meta.dir, "../../..");
export const binDir = (env: Env = process.env) => env.FACTORY_BIN_DIR ?? join(homedir(), ".local", "bin");
export const cliEntry = (repo: string) => join(repo, "packages", "tui", "src", "main.ts");

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function aliasError(name: string): string | null {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) return "use lowercase letters, digits, - or _, starting with a letter";
  return null;
}

const isShim = (path: string) => existsSync(path) && readFileSync(path, "utf8").split("\n")[1] === MARKER;

// The checkout a shim runs, from its `# repo:` line.
function shimRepo(path: string): string | null {
  const line = readFileSync(path, "utf8").split("\n").find((l) => l.startsWith("# repo: "));
  return line ? line.slice(8) : null;
}

export function shimScript(repo: string, bun: string): string {
  return [
    "#!/bin/sh",
    MARKER,
    "# The factory command. Written by preflight or `just set-alias`; rerun those instead of editing it.",
    `# repo: ${repo}`,
    `exec ${q(bun)} ${q(cliEntry(repo))} "$@"`,
    "",
  ].join("\n");
}

export interface AliasStatus {
  alias: string;
  path: string;
  installed: boolean;
  // The checkout the installed command runs.
  target: string | null;
  pointsHere: boolean;
  onPath: boolean;
}

export function aliasStatus(env: Env = process.env, repo = REPO): AliasStatus {
  const { alias } = loadConfig(env);
  const path = join(binDir(env), alias);
  const installed = isShim(path);
  const target = installed ? shimRepo(path) : null;
  return {
    alias,
    path,
    installed,
    target,
    pointsHere: target === repo,
    onPath: (env.PATH ?? "").split(delimiter).includes(binDir(env)),
  };
}

// Installs the command as `alias`, pointing at `repo`, and removes the previous alias's shim. Refuses a name that
// is already another command, unless `force`.
export function installAlias(
  alias: string,
  o: { repo?: string; env?: Env; force?: boolean; bun?: string } = {},
): { path: string; removed: string | null; onPath: boolean } {
  const env = o.env ?? process.env;
  const repo = o.repo ?? REPO;
  const problem = aliasError(alias);
  if (problem) throw new Error(`"${alias}": ${problem}`);
  const dir = binDir(env);
  const path = join(dir, alias);
  if (existsSync(path) && !isShim(path)) throw new Error(`${path} exists and isn't factory's command`);
  const other = Bun.which(alias, { PATH: env.PATH ?? "" });
  if (other && other !== path && !o.force) throw new Error(`"${alias}" is already a command (${other}); pick another name`);

  mkdirSync(dir, { recursive: true });
  writeFileSync(path, shimScript(repo, o.bun ?? Bun.which("bun") ?? process.execPath));
  chmodSync(path, 0o755);

  const previous = loadConfig(env).alias;
  const old = join(dir, previous);
  let removed: string | null = null;
  if (previous !== alias && isShim(old)) {
    rmSync(old);
    removed = old;
  }
  writeConfigFile({ alias, repo }, env);
  return { path, removed, onPath: (env.PATH ?? "").split(delimiter).includes(dir) };
}

export const PATH_HINT = 'add  export PATH="$HOME/.local/bin:$PATH"  to ~/.zprofile, then open a new terminal';
