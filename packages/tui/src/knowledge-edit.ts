// An entry of the knowledge store as a text file, for $EDITOR: a few `name: value` lines, `---`, then the body.
import { AGENT_JOBS, type AgentJob, type KnowledgeContent } from "@factory/core";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type EntryText = Pick<KnowledgeContent, "title" | "summary" | "body" | "jobs">;

export const entryFile = (e: EntryText) =>
  [`title: ${e.title}`, `summary: ${e.summary}`, `steps: ${e.jobs.join(", ")}`, `# steps: some of ${AGENT_JOBS.join(", ")}. Empty: every step that does the work.`, "---", e.body, ""].join("\n");

/** Reads it back, or says what's wrong with it. */
export function readEntryFile(text: string): EntryText | string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const rule = lines.indexOf("---");
  if (rule < 0) return "The --- line between the fields and the body is gone.";
  const out: EntryText = { title: "", summary: "", body: lines.slice(rule + 1).join("\n").trim(), jobs: [] };
  for (const l of lines.slice(0, rule)) {
    if (!l.trim() || l.startsWith("#")) continue;
    const [, name, value = ""] = l.match(/^(\w+):\s*(.*?)\s*$/) ?? [];
    if (name === "title" || name === "summary") out[name] = value;
    else if (name === "steps") {
      const steps = value.split(",").map((s) => s.trim()).filter(Boolean);
      const bad = steps.find((s) => !AGENT_JOBS.includes(s as AgentJob));
      if (bad) return `“${bad}” isn't a step: ${AGENT_JOBS.join(", ")}.`;
      out.jobs = steps as AgentJob[];
    } else return `Not a field: “${l}”.`;
  }
  return out;
}

/** Opens `text` in $VISUAL or $EDITOR (else vi) and returns what was saved. The terminal must be free for it. */
export function editText(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-edit-"));
  const file = join(dir, "entry.md");
  try {
    writeFileSync(file, text, { mode: 0o600 });
    const editor = (process.env.VISUAL || process.env.EDITOR || "vi").split(" ").filter(Boolean);
    const r = Bun.spawnSync([...editor, file], { stdio: ["inherit", "inherit", "inherit"] });
    if (r.exitCode !== 0) throw new Error(`${editor[0]} exited with ${r.exitCode}`);
    return readFileSync(file, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
