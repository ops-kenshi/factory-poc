// The learn job: after a work is delivered or stuck, Claude looks at what came out of it (structured output) and may
// propose changes to the knowledge store. They're checked here, then by the dispatcher, which writes them.
//
// The prompt holds only the outcome, so a work that ran fine costs next to nothing. Everything else (errors, commands,
// logs, the plan, settings, what's known already) is in files in the run's folder, which it can read when it needs
// them. The cards themselves are in neither: their text is untrusted, and what's learned is trusted by later runs.
import { type AgentSpec, formatLine, readCommands, sessionName } from "@factory/agent";
import { type ArtifactKind, type Job, KNOWLEDGE_JOB_TYPES, learnJsonSchema, redactSecrets, type Run, SETTING_KEYS, settingValue, validateLearn } from "@factory/core";
import type { Db } from "@factory/db";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { giveKnowledge } from "./knowledge.ts";
import type { JobHandler } from "./runner.ts";

// What the work wrote that goes in the prompt.
const OUTPUT: [ArtifactKind, string, number][] = [
  ["dev_summary", "What Development says it changed", 3_000],
  ["test_report", "What Testing says", 3_000],
];
const LOG_MAX = 100_000;
const FULL_CHARS = 12_000;
const COMMANDS = 40;

// Text from the work, without secrets, cut in the middle.
const clean = (text: string, max: number) => {
  const t = redactSecrets(text).trim();
  return t.length > max ? `${t.slice(0, max / 2)}\n… (cut) …\n${t.slice(-max / 2)}` : t;
};
// The same in a block it can't close early.
const block = (name: string, text: string, max: number) => `<data name="${name}">\n${clean(text, max).replace(/<\/data/gi, "<\\/data")}\n</data>`;

// A run's output as its pane showed it.
function logText(run: Run): string {
  const file = join(run.dir, "events.jsonl");
  if (!existsSync(file)) return "";
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((l) => formatLine(l) ?? [])
    .join("\n")
    .replace(/\x1b\[[0-9;]*m/g, "");
}

// The Bash commands a run ran: the failed ones first, each once.
function commandsText(run: Run): string {
  const all = readCommands(run.dir);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const c of [...all.filter((x) => x.failed), ...all.filter((x) => !x.failed)]) {
    if (seen.has(c.command) || lines.length >= COMMANDS) continue;
    seen.add(c.command);
    const times = all.filter((x) => x.command === c.command).length;
    lines.push(`${c.failed ? "failed" : "ok    "} ${times > 1 ? `(${times}x) ` : ""}${c.command.replace(/\s*\n\s*/g, " ⏎ ").slice(0, 200)}`);
  }
  return lines.join("\n");
}

// The active entries a learn run can see: the project's and the global ones.
const activeEntries = (db: Db, projectId: string) => db.knowledge.list(projectId).filter((e) => !e.archived);

// `deny`: rules every run gets (controlRules).
export function learnHandler(db: Db, deny: string[] = []): JobHandler {
  return {
    async prepare(job: Job, run: Run): Promise<AgentSpec | null> {
      const work = job.workId ? db.works.get(job.workId) : null;
      const project = db.projects.get(job.projectId);
      if (!work || !project) throw new Error("The work is gone");
      const settings = db.settings.get(project.id);
      const jobs = db.jobs.ofWork(work.id).filter((j) => !KNOWLEDGE_JOB_TYPES.includes(j.type));
      const runs = jobs.flatMap((j) => db.jobs.runs(j.id).map((r) => ({ ...r, type: j.type })));

      // In full: what this work's runs were given (the ones it may have proved wrong), up to a size.
      const entries = activeEntries(db, project.id);
      const given = new Set(db.knowledge.givenTo(runs.map((r) => r.id)));
      let room = FULL_CHARS;
      const full = entries.filter((e) => given.has(e.id) && !e.pinned && (room -= e.body.length) >= 0);
      const titles = entries.filter((e) => !full.includes(e));
      const decided = db.knowledge.decided(project.id);
      mkdirSync(run.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(run.dir, "entries.json"), JSON.stringify(full.map((e) => e.id)));

      // The files it can ask for, each with what's in it. Empty ones are left out.
      const dir = join(run.dir, "more");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const files: string[] = [];
      const file = (name: string, what: string, text: string, max = LOG_MAX) => {
        if (!text.trim()) return;
        writeFileSync(join(dir, name), `${clean(text, max)}\n`);
        files.push(`- ${join(dir, name)}: ${what}`);
      };
      const where = (e: { projectId: string | null }) => (e.projectId ? "project" : "global");
      file(
        "knowledge.md",
        "what's known already, with the ids to edit or confirm, and what was turned down. Read it before you add, edit or confirm anything",
        [
          "# Entries this work's runs were given (you can edit these)",
          ...(full.length ? full.map((e) => `\n## ${e.id} · ${where(e)} ${e.kind} · ${e.title}\n${e.summary}\n\n${e.body}`) : ["(none)"]),
          "\n# The other entries (you can confirm these)",
          ...(titles.length ? titles.map((e) => `- ${e.id} · ${where(e)} ${e.kind} · ${e.title}: ${e.summary}`) : ["(none)"]),
          "\n# Proposed or turned down before: don't propose these again",
          ...(decided.length ? decided.map((c) => `- ${c.state}: ${c.after.title}${c.after.kind === "setting" ? ` = ${JSON.stringify(c.after.body)}` : ""}`) : ["(none)"]),
        ].join("\n"),
      );
      file("settings.md", "the project settings you can propose to change, as they are now", SETTING_KEYS.map((k) => `## ${k}\n${settingValue(settings, k) || "(empty)"}`).join("\n\n"));
      file("plan.md", "the plan", db.works.artifacts(work.id, "plan")[0]?.content ?? "");
      file("test-log.md", "the end of the last test run", db.works.artifacts(work.id, "test_log")[0]?.content ?? "");
      for (const r of runs) {
        const name = `${r.type.replace(/[^a-z]+/g, "-")}-${r.id.slice(-6)}`;
        const which = `${r.type}, attempt ${r.attempt} (${r.outcome})`;
        file(`${name}-error.md`, `the error of ${which}`, r.error ?? "");
        file(`${name}-commands.md`, `the commands of ${which}, failed ones first`, commandsText(r));
        file(`${name}-log.md`, `the whole log of ${which}; long, so read it last`, logText(r));
      }

      const fine = job.payload.outcome === "delivered" && runs.every((r) => r.outcome === "succeeded");
      const prompt = [
        `# What did WO-${work.number} teach?`,
        "",
        fine
          ? "It was delivered, and every step passed on its first try."
          : job.payload.outcome === "delivered"
            ? "It was delivered, after some steps failed and were tried again."
            : "It got stuck and waits for a person.",
        ...(job.payload.outcome === "stuck" && work.waitingReason ? [block("why it's stuck", work.waitingReason, 2_000)] : []),
        "",
        "## Its runs",
        "",
        ...runs.map((r) => `- ${r.type}, attempt ${r.attempt}: ${r.outcome}${r.finishedAt ? ` after ${Math.round((r.finishedAt - r.startedAt) / 1000)}s` : ""}`),
        "",
        "## What came out of it",
        "",
        ...OUTPUT.flatMap(([kind, name, max]) => {
          const a = db.works.artifacts(work.id, kind)[0];
          return a?.content ? [block(name, a.content, max)] : [];
        }),
        "",
        "## More, if you need it",
        "",
        "Open these with Read only when the above suggests there's something to learn, and only the ones that would show it:",
        "",
        ...files,
        ...(run.attempt > 1 && job.lastError ? ["", "## Your last answer had problems", "", job.lastError, "", "Fix them and answer again."] : []),
        "",
      ].join("\n");

      const model = settings.models.learn;
      return {
        dir: run.dir,
        cwd: run.dir,
        title: `learning from WO-${work.number} (attempt ${run.attempt})`,
        session: sessionName(`fc-${project.name}-wo-${work.number}-learn-${run.id.slice(-6)}`),
        prompt,
        systemPrompt: giveKnowledge(db, run, { job: "learn", projectId: project.id }).systemPrompt,
        claude: { sessionId: crypto.randomUUID(), model: model.model, effort: model.effort, tools: "Read", jsonSchema: JSON.stringify(learnJsonSchema()), settings: { permissions: { deny } } },
      };
    },

    finish(job, run, r) {
      if (r.exitCode !== 0) return { ok: false, error: `claude exited with ${r.exitCode}${r.stderr ? `: ${r.stderr}` : ""}` };
      if (!r.result) return { ok: false, error: "The run left no result" };
      if (r.result.isError) return { ok: false, error: r.result.text || "Claude reported an error" };
      const full = JSON.parse(readFileSync(join(run.dir, "entries.json"), "utf8")) as string[];
      const { projectId } = job;
      const v = validateLearn(r.result.structuredOutput, { entries: activeEntries(db, projectId), full, projectId, settings: db.settings.get(projectId), decided: db.knowledge.decided(projectId) });
      if (!v.ok) return { ok: false, error: `The answer had problems:\n${v.errors.map((e) => `- ${e}`).join("\n")}` };
      const { add, edit, confirm, settings } = v.value;
      const some = add.length + edit.length + confirm.length + settings.length > 0;
      return {
        ok: true,
        events: some ? [{ kind: "knowledge.proposed", source: "runner", payload: { by: "learn", output: v.value, full } }] : [],
        summary: { added: add.length, edited: edit.length, confirmed: confirm.length, settings: settings.length },
      };
    },
  };
}
