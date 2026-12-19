// The work-creation job: Claude groups a project's ready-for-ai cards into works (structured output, no tools), and
// the result is checked against the cards it was given before the dispatcher writes any work.
import { sessionName, type AgentSpec } from "@factory/agent";
import { intakeStatuses, type Job, type Run, validateWorkCreation, workCreationJsonSchema } from "@factory/core";
import type { Db } from "@factory/db";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cardMarkdown, wrapCard } from "./card-text.ts";
import { giveKnowledge } from "./knowledge.ts";
import type { JobHandler } from "./runner.ts";

type CardRef = { id: string; dateUpdated: number };

export function workCreationHandler(db: Db): JobHandler {
  return {
    async prepare(job: Job, run: Run): Promise<AgentSpec | null> {
      const project = db.projects.get(job.projectId);
      if (!project) throw new Error("The project is gone");
      const settings = db.settings.get(project.id);
      if (!settings.statuses["ready for ai"]) throw new Error("No status is set for “ready for ai”");
      // The cards as they are now, of those the job was queued for that are still waiting for a work.
      const wanted = new Set(((job.payload.cards ?? []) as CardRef[]).map((c) => c.id));
      const cards = db.cards.candidates(project.id, intakeStatuses(settings), { includeTriaged: true }).filter((c) => wanted.has(c.id));
      if (!cards.length) return null;

      const refs: CardRef[] = cards.map((c) => ({ id: c.id, dateUpdated: c.dateUpdated }));
      mkdirSync(run.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(run.dir, "cards.json"), JSON.stringify(refs));

      const open = db.works.list(project.id, { status: ["pending", "active", "waiting"] });
      const review = db.works.list(project.id, { status: ["delivered"] }).filter((w) => w.prUrl).slice(0, 20);
      const prompt = [
        "# Group these cards into works",
        "",
        `Project: ${project.name}. Repo: ${project.repoPath}. Base branch: ${settings.git.baseBranch || "the default branch"}.`,
        "",
        "## Open works",
        "",
        ...(open.length ? open.map((w) => `- WO-${w.number} “${w.title}”: cards ${w.cards.map((c) => c.cardId).join(", ")}`) : ["(none)"]),
        "",
        "## Delivered works (their PRs may still be in review)",
        "",
        ...(review.length ? review.map((w) => `- WO-${w.number} “${w.title}”: branch ${w.branch ?? "(none)"}, PR ${w.prUrl}, cards ${w.cards.map((c) => c.cardId).join(", ")}`) : ["(none)"]),
        "",
        `## Cards (${cards.length})`,
        "",
        ...cards.map((c) => wrapCard(c.id, c.customId, cardMarkdown(db.cards.raw(project.id, c.id) ?? { name: c.name }))),
        ...(run.attempt > 1 && job.lastError
          ? ["", "## Your last answer had problems", "", job.lastError, "", "Fix them and answer again."]
          : []),
        "",
      ].join("\n");

      const model = settings.models["work-creation"];
      return {
        dir: run.dir,
        cwd: run.dir,
        title: `work creation for ${project.name} (${cards.length} cards)`,
        session: sessionName(`fc-${project.name}-groups-${run.id.slice(-6)}`),
        prompt,
        systemPrompt: giveKnowledge(db, run, { job: "work-creation", projectId: project.id }).systemPrompt,
        claude: {
          sessionId: crypto.randomUUID(),
          model: model.model,
          effort: model.effort,
          tools: "",
          jsonSchema: JSON.stringify(workCreationJsonSchema()),
        },
      };
    },

    finish(job, run, r) {
      if (r.exitCode !== 0) return { ok: false, error: `claude exited with ${r.exitCode}${r.stderr ? `: ${r.stderr}` : ""}` };
      if (!r.result) return { ok: false, error: "The run left no result" };
      if (r.result.isError) return { ok: false, error: r.result.text || "Claude reported an error" };
      const cards = JSON.parse(readFileSync(join(run.dir, "cards.json"), "utf8")) as CardRef[];
      const v = validateWorkCreation(
        r.result.structuredOutput,
        cards.map((c) => c.id),
        db.works.list(job.projectId).filter((w) => w.status !== "cancelled").map((w) => w.number),
      );
      if (!v.ok) return { ok: false, error: `The answer had problems:\n${v.errors.map((e) => `- ${e}`).join("\n")}` };
      return {
        ok: true,
        events: [{ kind: "work_creation.proposed", source: "runner", payload: { output: v.value, cards } }],
        summary: { works: v.value.works.length, ignored: v.value.ignored.length, needsHuman: v.value.needs_human.length },
      };
    },
  };
}
