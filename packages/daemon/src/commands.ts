// What agent runs may run: the folders put first on PATH, and the commands Claude Code refused a run because nobody
// was there to approve them, as rules you can allow.
import { type AllowChoice, DEFAULT_ALIAS, type Settings, statePaths } from "@factory/core";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The project's "Folders first on PATH". One that isn't there would silently leave another version in use: an error. */
export function toolDirs(path: Settings["agent"]["path"]): string[] {
  return path.map((p) => {
    const dir = p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
    if (!existsSync(dir)) throw new Error(`${p} isn't there (settings → Commands → Folders first on PATH)`);
    return dir;
  });
}

/** PATH for a command the daemon runs itself (worktree setup, the test gate), so it uses what the agents use. */
export const toolEnv = (dirs: string[]): Record<string, string> => (dirs.length ? { PATH: [...dirs, process.env.PATH ?? ""].join(":") } : {});

// Tools whose next word says what they do: allowing `npm install` covers its arguments too.
const TOOLS = new Set(["npm", "pnpm", "yarn", "bun", "pip", "pip3", "uv", "poetry", "pipenv", "cargo", "go", "bundle", "composer", "make", "just"]);
// Never offered: factory does these itself or denies them, or allowing them can't help (nvm is a shell function the
// run does not have, which the PATH setting is for; ls is refused by folder).
const NEVER = /^(git\s+(push|commit)|gh|nvm|sudo|su|rm|curl|wget|ssh|scp|ls)\b/;
// Plain words only. Quotes, substitutions and redirects are left out, and so is `*`, which a rule reads as "anything".
const PLAIN = /^[\w@%+=:,./~ -]{1,120}$/;

/** The refused commands that can be allowed, each with its permission rules. A joined command gives only its tool parts. */
export function allowChoices(refused: string[], have: string[]): AllowChoice[] {
  const out = new Map<string, AllowChoice>();
  for (const command of refused) {
    const parts = command.split(/&&|\|\||[;|\n]/).map((p) => p.trim().replace(/\s+/g, " "));
    for (const part of parts) {
      const [tool = "", sub = ""] = part.split(" ");
      if (!PLAIN.test(part) || NEVER.test(part) || (parts.length > 1 && !TOOLS.has(tool))) continue;
      const choice: AllowChoice =
        TOOLS.has(tool) && /^\w/.test(sub) ? { label: `${tool} ${sub} …`, rules: [`Bash(${tool} ${sub})`, `Bash(${tool} ${sub} *)`] } : { label: part, rules: [`Bash(${part})`] };
      if (!choice.rules.every((r) => have.includes(r))) out.set(choice.label, choice);
    }
  }
  return [...out.values()];
}

/**
 * Deny rules that keep a run from controlling factory (`<alias> cmd`), whatever the project allows: what it reads, such
 * as a card, is written by other people, and those commands apply at once.
 */
export const controlRules = (home: string, alias: string): string[] => [
  ...[...new Set([alias, DEFAULT_ALIAS])].flatMap((a) => [`Bash(${a})`, `Bash(${a} *)`]),
  "Bash(bun *packages/tui/src/main.ts*)",
  `Read(/${statePaths(home).auth})`,
];
