// The one-shot script a run's tmux session runs (like cards' launch.py): absolute paths, the prompt on stdin, the exit
// code written last (atomically), and the stream-json piped through the pane formatter while it's saved.
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const FORMAT_TS = resolve(import.meta.dir, "format.ts");

// Secrets a run must never see; the daemon's own environment may hold them.
export const SCRUBBED_ENV = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "CLICKUP_TOKEN", "CLICKUP_API_TOKEN", "CLICKUP_API_KEY"];

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function writeRunScript(o: { dir: string; cwd: string; argv: string[]; bun: string; path: string; title: string }): string {
  const d = (f: string) => shq(join(o.dir, f));
  const script = [
    "#!/bin/sh",
    `# factory run: ${o.title.replace(/\n/g, " ")}`,
    `unset ${SCRUBBED_ENV.join(" ")}`,
    `export PATH=${shq(o.path)}`,
    // `<alias> cmd` refuses to work in a run.
    "export FACTORY_RUN=1",
    `cd ${shq(o.cwd)} || { echo 127 > ${d("exit_code")}; exit 127; }`,
    `{ ${o.argv.map(shq).join(" ")} < ${d("prompt.md")} 2>> ${d("stderr.log")}`,
    `  echo $? > ${d("exit_code.tmp")} && mv ${d("exit_code.tmp")} ${d("exit_code")}; } \\`,
    `  | tee -a ${d("events.jsonl")} | ${shq(o.bun)} ${shq(FORMAT_TS)}`,
    "",
  ].join("\n");
  const file = join(o.dir, "run.sh");
  writeFileSync(file, script, { mode: 0o700 });
  return file;
}
