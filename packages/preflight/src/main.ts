// The preflight checks, started by preflight.sh once the tools are installed. Prints each check, then asks about
// each credential that isn't set up (paste the ClickUp token, run gh / claude's login). Exits 1 if anything still
// fails.
//
//   bun packages/preflight/src/main.ts           checks, then questions
//   bun packages/preflight/src/main.ts --check   checks only (also when not on a terminal)
import { CHECKS, type Check, type Outcome, runCheck, saveClickUpToken } from "./checks.ts";
import { AMBER, askSecret, BOLD, DIM, GREEN, pick, RED } from "./prompt.ts";

const width = Math.max(...CHECKS.map((c) => c.name.length)) + 2;
const interactive = !process.argv.includes("--check") && process.stdin.isTTY && process.stdout.isTTY;

function print(c: Check, o: Outcome): void {
  const mark = o.status !== "fail" ? GREEN("✓") : c.group === "credentials" ? AMBER("?") : RED("✗");
  console.log(`  ${mark} ${c.name.padEnd(width)}${o.status === "fixed" ? "set up: " : ""}${o.status === "fail" ? o.detail : DIM(o.detail)}`);
  if (o.status === "fail" && o.hint && !(interactive && c.fix)) console.log(`    ${" ".repeat(width)}${DIM(`→ ${o.hint}`)}`);
}

async function group(name: string, checks: Check[]): Promise<Map<Check, Outcome>> {
  console.log(BOLD(name));
  const outcomes = await Promise.all(checks.map(runCheck));
  checks.forEach((c, i) => print(c, outcomes[i]!));
  return new Map(checks.map((c, i) => [c, outcomes[i]!]));
}

// Asks about one failing credential until it passes or you skip it.
async function fix(c: Check, outcome: Outcome): Promise<Outcome> {
  const f = c.fix;
  if (!f) return outcome;
  for (;;) {
    console.log();
    const go = await pick(`${c.name}: ${outcome.detail}.`, [
      { label: f.kind === "clickup-token" ? "Paste a token" : "Log in", hint: f.kind === "run" ? f.argv.join(" ") : outcome.hint, value: true },
      { label: "Skip for now", value: false },
    ]);
    if (!go) return outcome;
    if (f.kind === "clickup-token") {
      const token = await askSecret("ClickUp API token");
      try {
        process.stdout.write(DIM("  checking with ClickUp…\r"));
        outcome = await saveClickUpToken(token);
      } catch (err) {
        console.log(`\x1b[2K  ${RED(`✗ ${err instanceof Error ? err.message : String(err)}`)}`);
        continue;
      }
    } else {
      console.log(DIM(`› ${f.argv.join(" ")}`));
      Bun.spawnSync(f.argv, { stdio: ["inherit", "inherit", "inherit"] });
      outcome = await runCheck(c);
    }
    process.stdout.write("\x1b[2K");
    print(c, outcome);
    if (outcome.status !== "fail") return outcome;
  }
}

const requirements = await group("Requirements", CHECKS.filter((c) => c.group === "requirements"));
console.log();
const credentials = await group("Credentials", CHECKS.filter((c) => c.group === "credentials"));

if (interactive) {
  for (const [c, o] of credentials) if (o.status === "fail") credentials.set(c, await fix(c, o));
}

const failed = [...requirements.values(), ...credentials.values()].filter((o) => o.status === "fail").length;
console.log();
console.log(failed ? `${failed} still to fix. Run \`just preflight\` again when ready.` : GREEN(BOLD("Ready.")));
process.exit(failed ? 1 : 0);
