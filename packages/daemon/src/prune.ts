// The prune job: Claude goes through a shortlist of one scope's entries (picked by `shortlist`, so it never reads them
// all) and archives, merges or tightens them. Its scope is in the payload: "global" or a project's id. A global prune is
// filed under the most recently active project, as every job needs one.
import { type AgentSpec, sessionName } from "@factory/agent";
import { type Job, pruneJsonSchema, type Run, shortlist, validatePrune } from "@factory/core";
import type { Db } from "@factory/db";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { giveKnowledge } from "./knowledge.ts";
import type { JobHandler } from "./runner.ts";

export const scopeOf = (scope: unknown): string | null => (scope === "global" ? null : String(scope));
const DAY = 86_400_000;

export function pruneHandler(db: Db): JobHandler {
  const entriesOf = (projectId: string | null) => db.knowledge.list(projectId).filter((e) => e.projectId === projectId && !e.archived);
  return {
    async prepare(job: Job, run: Run): Promise<AgentSpec | null> {
      const project = db.projects.get(job.projectId);
      if (!project) throw new Error("The project is gone");
      const scope = scopeOf(job.payload.scope);
      const usage = db.knowledge.usage();
      const { full, rest } = shortlist(entriesOf(scope), usage);
      if (!full.length) return null;
      mkdirSync(run.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(run.dir, "entries.json"), JSON.stringify(full.map((e) => e.id)));

      const prompt = [
        `# Prune the ${scope ? `knowledge of the project ${project.name}` : "global knowledge"}`,
        "",
        `## Entries to review (${full.length})`,
        "",
        ...full.map((e) => {
          const u = usage.get(e.id);
          const facts = [
            e.kind,
            `${Math.floor((Date.now() - e.createdAt) / DAY)} days old`,
            ...(e.kind === "limitation" ? [] : [`given to ${u?.given ?? 0} runs`]),
            ...(e.kind === "script" ? [`called by ${u?.called ?? 0}`] : []),
            `seen ${e.seen} more times`,
            `for ${e.jobs.join(", ") || "every step"}`,
          ];
          return `<entry id="${e.id}">\n${facts.join(" · ")}\nTitle: ${e.title}\nSummary: ${e.summary}\n\n${e.body.replace(/<\/entry/gi, "<\\/entry")}\n</entry>`;
        }),
        "",
        `## The rest of the store (${rest.length})`,
        "",
        ...(rest.length ? rest.map((e) => `- ${e.kind} · ${e.title}: ${e.summary}`) : ["(none)"]),
        ...(run.attempt > 1 && job.lastError ? ["", "## Your last answer had problems", "", job.lastError, "", "Fix them and answer again."] : []),
        "",
      ].join("\n");

      const model = db.settings.get(project.id).models.prune;
      return {
        dir: run.dir,
        cwd: run.dir,
        title: `pruning ${scope ? project.name : "global"} knowledge (${full.length} entries)`,
        session: sessionName(`fc-${scope ? project.name : "global"}-prune-${run.id.slice(-6)}`),
        prompt,
        systemPrompt: giveKnowledge(db, run, { job: "prune", projectId: project.id }).systemPrompt,
        claude: { sessionId: crypto.randomUUID(), model: model.model, effort: model.effort, tools: "", jsonSchema: JSON.stringify(pruneJsonSchema()) },
      };
    },

    finish(job, run, r) {
      if (r.exitCode !== 0) return { ok: false, error: `claude exited with ${r.exitCode}${r.stderr ? `: ${r.stderr}` : ""}` };
      if (!r.result) return { ok: false, error: "The run left no result" };
      if (r.result.isError) return { ok: false, error: r.result.text || "Claude reported an error" };
      const full = JSON.parse(readFileSync(join(run.dir, "entries.json"), "utf8")) as string[];
      const v = validatePrune(r.result.structuredOutput, entriesOf(scopeOf(job.payload.scope)).filter((e) => full.includes(e.id)));
      if (!v.ok) return { ok: false, error: `The answer had problems:\n${v.errors.map((e) => `- ${e}`).join("\n")}` };
      return {
        ok: true,
        events: [{ kind: "knowledge.proposed", source: "runner", payload: { by: "prune", scope: job.payload.scope, output: v.value, full } }],
        summary: { archived: v.value.archive.length, merged: v.value.merge.length, edited: v.value.edit.length },
      };
    },
  };
}
