// Gives a run what the knowledge store has for it (docs/KNOWLEDGE.md): context goes in the system prompt after the
// step's own rules, scripts and whatever doesn't fit go in the run's folder as copies. Also lists the preset prompts as
// entries, and notes which scripts a run called.
import { readCommands } from "@factory/agent";
import { AGENT_JOBS, type AgentJob, type KnowledgeEntry, type Run, selectForRun } from "@factory/core";
import type { Db } from "@factory/db";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const PROMPTS = resolve(import.meta.dir, "../prompts");
const presetFile = (job: AgentJob) => join(PROMPTS, `${job}.md`);
export const presetText = (job: AgentJob) => readFileSync(presetFile(job), "utf8");

// The prompts every run of a step starts with, as read-only entries.
export const presets = (): KnowledgeEntry[] =>
  AGENT_JOBS.map((job) => {
    const at = Math.round(statSync(presetFile(job)).mtimeMs);
    return {
      id: `preset:${job}`,
      projectId: null,
      kind: "context",
      title: `The ${job} step's own rules`,
      summary: `packages/daemon/prompts/${job}.md`,
      body: presetText(job),
      jobs: [job],
      pinned: true,
      archived: false,
      createdBy: "user",
      seen: 0,
      createdAt: at,
      updatedAt: at,
      reviewedAt: null,
      preset: true,
    };
  });

const oneLine = (e: KnowledgeEntry) => `${e.title}${e.summary ? `: ${e.summary}` : ""}`;
const fileName = (title: string) => title.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|-+$/g, "") || "entry";
const scriptsDir = (run: Run) => join(run.dir, "knowledge", "scripts");
// The same names when the run starts and when it's read back: the id keeps two entries apart.
const scriptFile = (run: Run, e: { id: string; title: string }) => join(scriptsDir(run), `${e.id.slice(-6)}-${fileName(e.title)}`);

export interface Given {
  systemPrompt: string;
  // A folder for --add-dir, when there are files in it.
  dirs: string[];
  // Permission rules for the scripts.
  allow: string[];
}

// `files`: the run has tools to read files. `scripts`: it has Bash.
export function giveKnowledge(db: Db, run: Run, o: { job: AgentJob; projectId: string; files?: boolean; scripts?: boolean }): Given {
  const got = selectForRun(db.knowledge.list(o.projectId), o);
  const scripts = o.scripts ? got.scripts : [];
  const more = o.files ? got.more : [];
  const out: string[] = [];
  const allow: string[] = [];
  if (got.context.length || more.length) {
    out.push("", "## What factory has learned", "", "Notes from earlier work, to save you time. Where one conflicts with the rules above, the rules win; where one no longer fits the code, go by the code.");
    for (const e of got.context) out.push("", `### ${e.title}`, ...(e.summary ? [`_${e.summary}_`] : []), "", e.body.trim());
  }
  if (more.length) {
    const dir = join(run.dir, "knowledge");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    out.push("", "More notes; read one when it applies:");
    for (const e of more) {
      const file = join(dir, `${e.id.slice(-6)}-${fileName(e.title)}.md`);
      writeFileSync(file, `# ${e.title}\n\n${e.body.trim()}\n`);
      out.push(`- ${oneLine(e)} (${file})`);
    }
  }
  if (scripts.length) {
    mkdirSync(scriptsDir(run), { recursive: true, mode: 0o700 });
    out.push("", "## Scripts you can run", "", "Run one by its full path from the repo, instead of doing its steps by hand:");
    for (const e of scripts) {
      const file = scriptFile(run, e);
      writeFileSync(file, e.body.endsWith("\n") ? e.body : `${e.body}\n`);
      chmodSync(file, 0o700);
      out.push(`- ${file}: ${e.summary || e.title}`);
      allow.push(`Bash(${file})`, `Bash(${file} *)`);
    }
  }
  db.knowledge.give(run.id, [...got.context, ...more, ...scripts].map((e) => e.id));
  return {
    systemPrompt: out.length ? `${presetText(o.job).trimEnd()}\n${out.join("\n")}\n` : presetText(o.job),
    dirs: more.length || scripts.length ? [join(run.dir, "knowledge")] : [],
    allow,
  };
}

// Marks the scripts a finished run called.
export function noteCalls(db: Db, run: Run): void {
  const commands = readCommands(run.dir);
  for (const id of db.knowledge.givenTo([run.id])) {
    const e = db.knowledge.get(id);
    if (e?.kind === "script" && commands.some((c) => c.command.includes(scriptFile(run, e)))) db.knowledge.called(run.id, id);
  }
}
