// `just set-alias <name> [--force]`: renames the factory command. Writes ~/.local/bin/<name>, removes the old one,
// and saves the alias in ~/.config/factory/config.json.
import { installAlias, PATH_HINT } from "./alias.ts";
import { DIM, GREEN, RED } from "./prompt.ts";

const args = process.argv.slice(2);
const force = args.includes("--force");
const name = args.find((a) => !a.startsWith("--"));
if (!name) {
  console.error("usage: just set-alias <name> [--force]");
  process.exit(2);
}

try {
  const r = installAlias(name, { force });
  console.log(`${GREEN("✓")} ${name} ${DIM(`→ ${r.path}`)}`);
  if (r.removed) console.log(DIM(`  removed ${r.removed}`));
  if (!r.onPath) console.log(DIM(`  ~/.local/bin isn't on your PATH: ${PATH_HINT}`));
} catch (err) {
  console.error(RED(`✗ ${err instanceof Error ? err.message : String(err)}`));
  process.exit(1);
}
