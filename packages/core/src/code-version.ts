// A fingerprint of factory's own code in this checkout: the daemon reports the one it loaded in /health, and the TUI
// compares it with the checkout's now, so a daemon left running from older code is restarted instead of reused.
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");
const GLOBS = ["packages/*/src/**/*.ts", "packages/clickup/vendor/task-click-up/src/**/*.ts", "packages/daemon/prompts/*.md", "packages/agent/tmux.conf"];

let cached: string | null = null;

export function codeVersion(root = ROOT): string {
  if (cached && root === ROOT) return cached;
  const files = GLOBS.flatMap((g) => [...new Glob(g).scanSync({ cwd: root, onlyFiles: true })])
    .filter((f) => !f.endsWith(".test.ts"))
    .sort();
  const hash = new Bun.CryptoHasher("sha256");
  for (const f of files) hash.update(`${f}\0`).update(readFileSync(resolve(root, f))).update("\0");
  const version = hash.digest("hex").slice(0, 12);
  if (root === ROOT) cached = version;
  return version;
}
