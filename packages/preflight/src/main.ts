// The preflight checks, started by preflight.sh once the tools are installed. Prints each check, then asks about each
// one it can fix: the command's name (default "factory"), the ClickUp token, gh's and claude's logins, and the Claude
// token the run containers sign in with (kept in factory's .env). Exits 1 if anything still fails.
//
//   bun packages/preflight/src/main.ts           checks, then questions
//   bun packages/preflight/src/main.ts --check   checks only (also when not on a terminal)
import { loadConfig } from "@factory/core";
import { aliasStatus, installAlias, PATH_HINT } from "./alias.ts";
import { CHECKS, type Check, type Outcome, runCheck, saveClaudeToken, saveClickUpToken } from "./checks.ts";
import { AMBER, ask, askSecret, BOLD, DIM, GREEN, pick, RED } from "./prompt.ts";

const width = Math.max(...CHECKS.map((c) => c.name.length)) + 2;
const interactive = !process.argv.includes("--check") && process.stdin.isTTY && process.stdout.isTTY;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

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

// Names and installs the command. Asks until a name works; Enter keeps the current (or default) name.
async function fixAlias(c: Check, outcome: Outcome): Promise<Outcome> {
  const s = aliasStatus();
  // Installed and pointing here: only PATH is missing, which a file in ~/.zprofile fixes, not us.
  if (s.installed && s.pointsHere) {
    console.log(DIM(`    → ${PATH_HINT}`));
    return outcome;
  }
  console.log();
  console.log(DIM(s.installed ? `${s.alias} runs ${s.target}; it will run this checkout instead.` : "factory is run by one command, wherever the repo is."));
  for (;;) {
    const name = await ask("Command name", s.alias);
    try {
      const r = installAlias(name);
      if (r.removed) console.log(DIM(`  removed ${r.removed}`));
      break;
    } catch (err) {
      console.log(`  ${RED(`✗ ${errorText(err)}`)}`);
    }
  }
  const next = await runCheck(c);
  print(c, next);
  if (next.status === "fail" && next.hint) console.log(DIM(`    → ${next.hint}`));
  return next;
}

// Asks about one failing credential until it passes or you skip it.
async function fixCredential(c: Check, outcome: Outcome): Promise<Outcome> {
  const f = c.fix;
  if (!f || f.kind === "alias") return outcome;
  for (;;) {
    console.log();
    const go = await pick(`${c.name}: ${outcome.detail}.`, [
      { label: f.kind === "run" ? "Log in" : "Paste a token", hint: f.kind === "run" ? f.argv.join(" ") : outcome.hint, value: true },
      { label: "Skip for now", value: false },
    ]);
    if (!go) return outcome;
    if (f.kind === "clickup-token") {
      const token = await askSecret("ClickUp API token");
      try {
        process.stdout.write(DIM("  checking with ClickUp…\r"));
        outcome = await saveClickUpToken(token);
      } catch (err) {
        console.log(`\x1b[2K  ${RED(`✗ ${errorText(err)}`)}`);
        continue;
      }
    } else if (f.kind === "claude-token") {
      console.log(DIM("  Run `claude setup-token` in another terminal and sign in; it prints a token that lasts a year."));
      try {
        outcome = saveClaudeToken(await askSecret("Claude token"));
      } catch (err) {
        console.log(`  ${RED(`✗ ${errorText(err)}`)}`);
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

const results = new Map<Check, Outcome>();
for (const [name, key] of [["Requirements", "requirements"], ["Credentials", "credentials"]] as const) {
  const outcomes = await group(name, CHECKS.filter((c) => c.group === key));
  if (interactive) {
    for (const [c, o] of outcomes) {
      if (o.status !== "fail" || !c.fix) continue;
      outcomes.set(c, c.fix.kind === "alias" ? await fixAlias(c, o) : await fixCredential(c, o));
    }
  }
  for (const [c, o] of outcomes) results.set(c, o);
  console.log();
}

const failed = [...results.values()].filter((o) => o.status === "fail").length;
const { alias } = loadConfig();
console.log(
  failed
    ? `${failed} still to fix. Run \`just preflight\` again when ready.`
    : `${GREEN(BOLD("Ready."))} Start factory with ${BOLD(`${alias} start`)}.`,
);
process.exit(failed ? 1 : 0);
