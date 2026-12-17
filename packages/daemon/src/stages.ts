// The jobs a work runs after "go" (plan "AI runs → Stages"): moving its cards, its worktree, then Planning,
// Development and Testing in tmux, then Delivery (push, PR, card comments and statuses) in the daemon. Claude writes its notes outside the repo (--add-dir); the daemon commits the code
// itself, undoing any commit Claude made, never committing the files copied in, and runs the test command as the gate.
import { type AgentSpec, sessionName } from "@factory/agent";
import type { ClickUp, ClickUpCommentBlock } from "@factory/clickup";
import { isTriage, type Job, type Run, type Settings, type Work } from "@factory/core";
import { tracked } from "./footprints.ts";
import type { Db } from "@factory/db";
import {
  addWorktree,
  baseBranch,
  baseRef,
  committedSince,
  commitAll,
  createPr,
  diffStat,
  git,
  headSha,
  hookEnv,
  openPr,
  pushBranch,
  shell,
  undoCommitsSince,
  WorktreeError,
  worktreesDir,
} from "@factory/git";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cardMarkdown, wrapCard } from "./card-text.ts";
import { toolDirs, toolEnv } from "./commands.ts";
import { giveKnowledge, noteCalls } from "./knowledge.ts";
import type { JobHandler, Verdict } from "./runner.ts";

const TOOLS_READ = "Read,Glob,Grep,Write";
const TOOLS_EDIT = "Read,Edit,Write,Glob,Grep,Bash";
const FILES = { planning: "plan.md", development: "dev-summary.md", testing: "test-report.md" } as const;
const LOG_KEEP = 200;

// `gh`: its path, or null when it isn't on the daemon's PATH. `deny`: rules every run gets (controlRules).
type Ctx = { db: Db; clickup: () => Promise<ClickUp>; worksDir: string; gh: string | null; deny: string[] };

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "") || "work";

function load(ctx: Ctx, job: Job) {
  const work = job.workId ? ctx.db.works.get(job.workId) : null;
  if (!work) throw new Error("The work is gone");
  const project = ctx.db.projects.get(work.projectId);
  if (!project) throw new Error("The project is gone");
  return { work, project, settings: ctx.db.settings.get(project.id) };
}

// The folder where this work's stages write their notes.
const notesDir = (ctx: Ctx, w: Work) => join(ctx.worksDir, w.id, "rev-1");

const latest = (ctx: Ctx, w: Work, kind: Parameters<Db["works"]["artifacts"]>[1]) => ctx.db.works.artifacts(w.id, kind)[0] ?? null;

function cardsText(ctx: Ctx, w: Work): string {
  return w.cards
    .map((wc) => {
      const card = ctx.db.cards.get(w.projectId, wc.cardId);
      const text = cardMarkdown(ctx.db.cards.raw(w.projectId, wc.cardId) ?? { name: card?.name ?? wc.cardId });
      return wrapCard(wc.cardId, card?.customId ?? null, wc.part ? `${text}\n\n**This work does only this part of the card:** ${wc.part}` : text);
    })
    .join("\n\n");
}

// The card code for commits: the first card's custom id, else its id.
const cardKey = (ctx: Ctx, w: Work) => {
  const id = w.cards[0]?.cardId ?? "";
  return ctx.db.cards.get(w.projectId, id)?.customId ?? id;
};

const commitMessage = (template: string, key: string, subject: string) => template.replaceAll("{key}", key).replaceAll("{subject}", subject);

// The first line of a note, as a commit subject.
const subjectOf = (text: string, fallback: string) => {
  const line = text.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").trim() ?? "";
  return (line || fallback).slice(0, 72);
};

const tail = (text: string, n: number) => text.trimEnd().split("\n").slice(-n).join("\n");

// The checkout a stage runs in, and the base it compares with.
function checkout(ctx: Ctx, w: Work) {
  if (!w.worktreePath || !existsSync(w.worktreePath)) throw new Error("The work has no worktree yet");
  const base = latest(ctx, w, "base_sha")?.ref;
  if (!base) throw new Error("The work's base commit is unknown");
  const copied = JSON.parse(latest(ctx, w, "worktree")?.content ?? "[]") as string[];
  return { cwd: w.worktreePath, base, copied };
}

// Permission rules for edit stages. Whether Claude Code enforces them depends on its version and the machine's managed
// settings (docs/BASIC.md), so the daemon checks results itself too.
// `scripts`: the rules for the scripts it was given.
const ALWAYS = ["git status", "git diff", "git log", "git show"];
const agentSettings = (s: Settings, scripts: string[], deny: string[]) => {
  const test = s.agent.testCommand.trim();
  return {
    permissions: {
      allow: [
        ...(test ? [`Bash(${test})`, `Bash(${test} *)`] : []),
        ...ALWAYS.map((c) => `Bash(${c} *)`),
        ...s.agent.allowBash,
        ...scripts,
      ],
      deny: ["Bash(git push *)", "Bash(git commit *)", "Bash(gh *)", "Read(./.env*)", "Read(./**/.env*)", "WebFetch", ...deny],
    },
    attribution: { commit: "", pr: "" },
  };
}

// What the prompt says about commands, so a missing one shows up in the plan, or is reported at once.
const commandsNote = (s: Settings, stage: "planning" | "development" | "testing"): string[] => [
  "",
  "## Commands",
  "",
  stage === "planning"
    ? "Development and Testing run with nobody there to approve a command. Besides reading and editing files, they can count on these:"
    : "Nobody is there to approve a command. Besides reading and editing files, you can count on these:",
  ...[s.agent.testCommand.trim(), ...ALWAYS].filter(Boolean).map((c) => `- \`${c}\``),
  ...s.agent.allowBash.map((r) => `- rule: \`${r}\``),
  ...(s.agent.path.length ? ["", `First on PATH: ${s.agent.path.join(", ")}`] : []),
];

function agentSpec(ctx: Ctx, job: Job, run: Run, stage: keyof typeof FILES, prompt: string, cwd: string, settings: Settings, w: Work, projectName: string): AgentSpec {
  const notes = notesDir(ctx, w);
  const model = settings.models[stage];
  const known = giveKnowledge(ctx.db, run, { job: stage, projectId: w.projectId, files: true, scripts: stage !== "planning" });
  return {
    dir: run.dir,
    cwd,
    title: `WO-${w.number} ${stage} (attempt ${run.attempt})`,
    // The run's own id in the name: a retry after "r" starts again at attempt 1, while the last session may still be open.
    session: sessionName(`fc-${projectName}-wo-${w.number}-${stage}-${run.id.slice(-6)}`),
    prompt,
    systemPrompt: known.systemPrompt,
    path: toolDirs(settings.agent.path),
    claude: {
      sessionId: crypto.randomUUID(),
      model: model.model,
      effort: model.effort,
      tools: stage === "planning" ? TOOLS_READ : TOOLS_EDIT,
      permissionMode: "acceptEdits",
      addDirs: [notes, ...known.dirs],
      settings: stage === "planning" ? { permissions: { deny: ctx.deny } } : agentSettings(settings, known.allow, ctx.deny),
    },
  };
}

const retryNote = (job: Job, run: Run) =>
  run.attempt > 1 && job.lastError ? ["", "## The last attempt failed", "", "```", tail(job.lastError, 60), "```", "", "Fix that this time."] : [];

const agentFailed = (r: { exitCode: number; result: { isError: boolean; text: string } | null; stderr: string }): Verdict | null => {
  if (r.exitCode !== 0) return { ok: false, error: `claude exited with ${r.exitCode}${r.stderr ? `: ${r.stderr}` : ""}` };
  if (r.result?.isError) return { ok: false, error: r.result.text || "Claude reported an error" };
  return null;
};

// How a Development summary starts when it couldn't do the work (prompts/development.md).
const BLOCKED = /^#*\s*BLOCKED:[ \t]*/;

// A few commands on one line.
const short = (commands: string[]) => {
  const first = commands.slice(0, 3).map((c) => `\`${c.replace(/\s+/g, " ").slice(0, 60)}\``);
  return `${first.join(", ")}${commands.length > 3 ? ` and ${commands.length - 3} more` : ""}`;
};

const readNote = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim() : "");

// A note without its first line (the commit subject).
const noteBody = (text: string | null | undefined) => (text ?? "").split("\n").slice(1).join("\n").trim();

// The PR's title and body, from the work and what its stages wrote. Bold labels, no headers, no attribution line.
function prText(ctx: Ctx, w: Work, testCommand: string) {
  const cards = w.cards.map((wc) => ({ wc, card: ctx.db.cards.get(w.projectId, wc.cardId) }));
  const keys = cards.map(({ wc, card }) => card?.customId ?? wc.cardId);
  const title = `${keys.map((k) => `[${k}]`).join(" ")} ${w.title}`.slice(0, 200);
  const body = [w.summary, ""];
  for (const { wc, card } of cards) {
    body.push(`**${[`[${card?.customId ?? wc.cardId}]`, card?.name].filter(Boolean).join(" ")}**`);
    if (card?.url) body.push(`- ${card.url}`);
    if (wc.part) body.push(`- This PR does only this part: ${wc.part}`);
    body.push("");
  }
  const dev = noteBody(latest(ctx, w, "dev_summary")?.content);
  if (dev) body.push("**Changes**", "", dev, "");
  const tests = noteBody(latest(ctx, w, "test_report")?.content);
  body.push("**Tests**", "", ...(tests ? [tests, ""] : []), `- \`${testCommand}\` passed in the work's worktree.`);
  return { title, body: body.join("\n").trim() };
}

// The comment on a card grouping couldn't take, as ClickUp rich text: "[factory]" and what to do bold, the questions
// a bulleted list. It says it's from factory, so people know no one typed it.
export const NEEDS_INFO_HEAD = "This card needs more information before factory can work on it:";
export const needsInfoComment = (questions: string[]): ClickUpCommentBlock[] => [
  { text: FACTORY_MARK, attributes: { bold: true } },
  { text: ` ${NEEDS_INFO_HEAD}` },
  { text: "\n", attributes: {} },
  ...questions.flatMap((q) => [{ text: q }, { text: "\n", attributes: { list: { list: "bullet" } } }]),
  { text: "Add it to the card", attributes: { bold: true } },
  { text: "; factory picks the card up again after its next change. " },
  { text: "(Automated comment from factory.)", attributes: { italic: true } },
  { text: "\n", attributes: {} },
];
export const FACTORY_MARK = "[factory]";
// Whether a comment is factory's needs-info comment asking these questions (its text as ClickUp writes it from the
// blocks may differ in its list markers, so it's matched by its parts).
export const isNeedsInfoComment = (text: string, questions: string[]) =>
  text.startsWith(FACTORY_MARK) && text.includes(NEEDS_INFO_HEAD) && questions.every((q) => text.includes(q));

export function stageHandlers(ctx: Ctx): Record<string, JobHandler> {
  return {
    // Moves the work's cards to a step's status ("ai working" after go).
    "tracker.move": {
      kind: "shell",
      async run(job, run) {
        const { work, settings } = load(ctx, job);
        const step = String(job.payload.to ?? "ai working") as keyof Settings["statuses"];
        const status = settings.statuses[step];
        if (!status) return { ok: false, error: `No status is set for “${step}” (settings)` };
        // Into "ready for ai", only the cards still in triage: one someone moved on meanwhile stays where it is.
        const cards =
          step === "ready for ai"
            ? work.cards.filter((wc) => {
                const now = ctx.db.cards.get(work.projectId, wc.cardId)?.status;
                return now !== undefined && isTriage(settings, now);
              })
            : work.cards;
        const cu = tracked((await ctx.clickup()).api, ctx.db, { projectId: work.projectId, workId: work.id, jobId: job.id, runId: run.id });
        for (const wc of cards) await cu.setStatus(wc.cardId, status);
        return { ok: true, summary: { cards: cards.length, status } };
      },
    },

    // Cards grouping couldn't take for lack of information: the tag, and a comment (from factory) with what's missing.
    "tracker.needs-info": {
      kind: "shell",
      async run(job, run) {
        const tag = String(job.payload.tag ?? "");
        const cards = (job.payload.cards ?? []) as { id: string; question: string }[];
        if (!tag) return { ok: true, summary: { cards: 0 } };
        const api = (await ctx.clickup()).api;
        const cu = tracked(api, ctx.db, { projectId: job.projectId, jobId: job.id, runId: run.id });
        const byCard = new Map<string, string[]>();
        for (const c of cards) byCard.set(c.id, [...(byCard.get(c.id) ?? []), c.question]);
        for (const [cardId, questions] of byCard) {
          await cu.addTag(cardId, tag);
          if (!(await api.getComments(cardId)).some((c) => isNeedsInfoComment(c.comment_text ?? "", questions))) await cu.addComment(cardId, needsInfoComment(questions));
        }
        return { ok: true, summary: { cards: byCard.size, tag } };
      },
    },

    // A new work's cards had the "needs more info" tag: it comes off now they're in a work.
    "tracker.untag": {
      kind: "shell",
      async run(job, run) {
        const { work } = load(ctx, job);
        const tag = String(job.payload.tag ?? "");
        if (!tag) return { ok: true, summary: { cards: 0 } };
        const cu = tracked((await ctx.clickup()).api, ctx.db, { projectId: work.projectId, workId: work.id, jobId: job.id, runId: run.id });
        let removed = 0;
        for (const wc of work.cards) if (await cu.removeTag(wc.cardId, tag)) removed++;
        return { ok: true, summary: { removed, tag } };
      },
    },

    // The work's own checkout: branch factory/wo-<n>-<slug> from origin/<base>, the copy files, the setup command.
    worktree: {
      kind: "shell",
      async run(job, run) {
        const { work, project, settings } = load(ctx, job);
        if (!settings.worktree.enabled) return { ok: false, error: "Worktrees are off in settings; running in the main checkout isn't supported yet" };
        const root = project.repoPath;
        const base = settings.git.baseBranch || (await baseBranch(root));
        if (!base) return { ok: false, error: "The base branch is unknown: set it in settings" };
        await git(root, "fetch", "origin", base);
        const ref = await baseRef(root, base);
        const name = `factory-wo-${work.number}-${slug(work.title)}`;
        const branch = `factory/wo-${work.number}-${slug(work.title)}`;
        const path = join(worktreesDir(root, settings.worktree.dir), name);
        const env = toolEnv(toolDirs(settings.agent.path));
        const began = performance.now();
        let copied: string[] = [];
        if (existsSync(path) && (await git(path, "rev-parse", "--abbrev-ref", "HEAD")).out === branch) {
          // A retry: the worktree is there already; run the setup again.
          if (settings.worktree.setup.trim()) {
            const s = await shell(settings.worktree.setup, path, { ...hookEnv(root, path, branch), ...env });
            if (!s.ok) return { ok: false, error: `The setup command failed (exit ${s.code}):\n${tail(s.out, 20)}` };
          }
          copied = JSON.parse(latest(ctx, work, "worktree")?.content ?? "[]");
        } else {
          try {
            const r = await addWorktree(root, { ...settings.worktree, env, branch, base: ref, name });
            copied = r.copied;
          } catch (err) {
            const steps = err instanceof WorktreeError ? err.steps : [];
            const out = steps.find((s) => !s.ok)?.output ?? "";
            return { ok: false, error: `${err instanceof Error ? err.message : String(err)}${out ? `\n${tail(out, 20)}` : ""}` };
          }
        }
        const ms = Math.round(performance.now() - began);
        ctx.db.tx(() => {
          ctx.db.works.setCheckout(work.id, branch, path);
          ctx.db.works.addArtifact({ workId: work.id, kind: "branch", ref: branch, runId: run.id });
          ctx.db.works.addArtifact({ workId: work.id, kind: "worktree", ref: path, content: JSON.stringify(copied), runId: run.id });
        });
        const sha = await git(path, "rev-parse", "HEAD");
        if (!latest(ctx, work, "base_sha")) ctx.db.works.addArtifact({ workId: work.id, kind: "base_sha", ref: sha.out, runId: run.id });
        mkdirSync(notesDir(ctx, work), { recursive: true, mode: 0o700 });
        return { ok: true, summary: { branch, ms } };
      },
    },

    // Push, PR (an open one is reused), the PR link on each card (once), then "ready for human": a split card moves
    // only when the other works holding it are delivered too. Each step is safe to run again.
    delivery: {
      kind: "shell",
      async run(job, run) {
        const { work, project, settings } = load(ctx, job);
        const { cwd, base } = checkout(ctx, work);
        if (!ctx.gh) return { ok: false, error: "gh isn't on the daemon's PATH. Run `just preflight`, then restart the daemon." };
        const branch = work.branch;
        if (!branch) return { ok: false, error: "The work has no branch" };
        const human = settings.statuses["ready for human"];
        if (!human) return { ok: false, error: "No status is set for “ready for human” (settings)" };
        if (!(await committedSince(cwd, base))) return { ok: false, error: "The branch has no changes to deliver" };
        const baseName = settings.git.baseBranch || (await baseBranch(project.repoPath));
        if (!baseName) return { ok: false, error: "The base branch is unknown: set it in settings" };

        await pushBranch(cwd, branch);
        let url = await openPr(ctx.gh, cwd, branch);
        if (!url) {
          const { title, body } = prText(ctx, work, settings.agent.testCommand);
          url = await createPr(ctx.gh, cwd, { base: baseName, head: branch, title, body, draft: settings.delivery.draftPr });
        }
        ctx.db.tx(() => {
          ctx.db.works.setPr(work.id, url);
          if (latest(ctx, work, "pr")?.ref !== url) ctx.db.works.addArtifact({ workId: work.id, kind: "pr", ref: url, runId: run.id });
        });

        const api = (await ctx.clickup()).api;
        const cu = tracked(api, ctx.db, { projectId: work.projectId, workId: work.id, jobId: job.id, runId: run.id });
        const moved: string[] = [];
        for (const wc of work.cards) {
          const comments = await api.getComments(wc.cardId);
          if (!comments.some((c) => c.comment_text.includes(url))) await cu.addComment(wc.cardId, `Pull request for WO-${work.number} (${work.title}): ${url}`);
          if (ctx.db.works.openWithCard(work.projectId, wc.cardId, work.id).length === 0) {
            await cu.setStatus(wc.cardId, human);
            moved.push(wc.cardId);
          }
        }
        return { ok: true, summary: { pr: url, moved } };
      },
    },

    planning: {
      async prepare(job, run) {
        const { work, project, settings } = load(ctx, job);
        const { cwd } = checkout(ctx, work);
        const planFile = join(notesDir(ctx, work), FILES.planning);
        // Planned again: the last plan goes in the prompt, so its file can't pass for the new one.
        const again = typeof job.payload.round === "number";
        const lastPlan = again ? latest(ctx, work, "plan")?.content : null;
        if (again) rmSync(planFile, { force: true });
        const prompt = [
          `# Plan WO-${work.number}: ${work.title}`,
          "",
          work.summary,
          "",
          `Repo: ${project.repoPath} (you are in its worktree for this work). Test command: ${settings.agent.testCommand || "(none set)"}.`,
          `Write the plan to: ${planFile}`,
          "",
          "## Cards",
          "",
          cardsText(ctx, work),
          ...(again
            ? [
                "",
                "## This is a new plan",
                "",
                "The last one got stuck. Don't repeat what failed: question what it took for granted, and plan a way that gets past it. The branch may hold changes from before; check them.",
                ...(job.payload.why ? ["", "Why it got stuck:", "", "```", tail(String(job.payload.why), 60), "```"] : []),
                ...(job.payload.note ? ["", "**What the person in charge says about it, which goes before the last plan:**", "", String(job.payload.note)] : []),
                ...(lastPlan ? ["", "### The last plan", "", lastPlan] : []),
              ]
            : []),
          ...commandsNote(settings, "planning"),
          ...retryNote(job, run),
          "",
        ].join("\n");
        return agentSpec(ctx, job, run, "planning", prompt, cwd, settings, work, project.name);
      },
      async finish(job, run, r) {
        const failed = agentFailed(r);
        if (failed) return failed;
        const { work } = load(ctx, job);
        const plan = readNote(join(notesDir(ctx, work), FILES.planning));
        if (!plan) return { ok: false, error: `Planning didn't write ${FILES.planning}` };
        ctx.db.works.addArtifact({ workId: work.id, kind: "plan", content: plan, runId: run.id });
        return { ok: true };
      },
    },

    development: {
      async prepare(job, run) {
        const { work, project, settings } = load(ctx, job);
        const { cwd } = checkout(ctx, work);
        mkdirSync(run.dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(run.dir, "head.txt"), await headSha(cwd));
        const summaryFile = join(notesDir(ctx, work), FILES.development);
        // The last attempt's, which may say it was blocked.
        rmSync(summaryFile, { force: true });
        const prompt = [
          `# Implement WO-${work.number}: ${work.title}`,
          "",
          `Write the summary to: ${summaryFile}`,
          "",
          "## Plan",
          "",
          latest(ctx, work, "plan")?.content ?? "(no plan)",
          "",
          "## Cards",
          "",
          cardsText(ctx, work),
          ...commandsNote(settings, "development"),
          ...retryNote(job, run),
          "",
        ].join("\n");
        return agentSpec(ctx, job, run, "development", prompt, cwd, settings, work, project.name);
      },
      async finish(job, run, r) {
        noteCalls(ctx.db, run);
        const failed = agentFailed(r);
        if (failed) return failed;
        const { work, settings } = load(ctx, job);
        const { cwd, base, copied } = checkout(ctx, work);
        const undone = await undoCommitsSince(cwd, readFileSync(join(run.dir, "head.txt"), "utf8").trim());
        const summary = readNote(join(notesDir(ctx, work), FILES.development));
        const refused = r.result?.refused ?? [];
        // It said it can't go on. What it changed so far stays in the worktree, uncommitted, for the next attempt.
        const blocked = summary.match(BLOCKED);
        if (blocked) return { ok: false, error: `Blocked: ${summary.slice(blocked[0].length).trim() || "it didn't say why"}`, final: true, refused };
        const sha = await commitAll(cwd, commitMessage(settings.agent.commitTemplate, cardKey(ctx, work), subjectOf(summary, work.title)), copied);
        if (!(await committedSince(cwd, base))) {
          if (!refused.length) return { ok: false, error: "Development changed nothing" };
          return { ok: false, error: [`It changed nothing, and wasn't allowed to run ${short(refused)}`, r.result?.text ?? ""].join("\n").trim(), final: true, refused };
        }
        ctx.db.tx(() => {
          if (summary) ctx.db.works.addArtifact({ workId: work.id, kind: "dev_summary", content: summary, runId: run.id });
          if (sha) ctx.db.works.addArtifact({ workId: work.id, kind: "commit", ref: sha, content: "development", runId: run.id });
        });
        return { ok: true, summary: { commit: sha, undoneClaudeCommits: undone } };
      },
    },

    testing: {
      async prepare(job, run) {
        const { work, project, settings } = load(ctx, job);
        const { cwd, base } = checkout(ctx, work);
        if (!settings.agent.testCommand.trim()) throw new Error("No test command is set (settings → Commands)");
        mkdirSync(run.dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(run.dir, "head.txt"), await headSha(cwd));
        const reportFile = join(notesDir(ctx, work), FILES.testing);
        const prompt = [
          `# Test WO-${work.number}: ${work.title}`,
          "",
          `Test command: ${settings.agent.testCommand}`,
          `Write the report to: ${reportFile}`,
          "",
          "## Plan",
          "",
          latest(ctx, work, "plan")?.content ?? "(no plan)",
          "",
          "## The change so far (git diff --stat against the base)",
          "",
          "```",
          (await diffStat(cwd, base)) || "(none)",
          "```",
          ...commandsNote(settings, "testing"),
          ...retryNote(job, run),
          "",
        ].join("\n");
        return agentSpec(ctx, job, run, "testing", prompt, cwd, settings, work, project.name);
      },
      async finish(job, run, r) {
        noteCalls(ctx.db, run);
        const failed = agentFailed(r);
        if (failed) return failed;
        const { work, project, settings } = load(ctx, job);
        const { cwd, copied } = checkout(ctx, work);
        await undoCommitsSince(cwd, readFileSync(join(run.dir, "head.txt"), "utf8").trim());
        // The gate: the project's test command, run by the daemon.
        const gate = await shell(settings.agent.testCommand, cwd, { ...hookEnv(project.repoPath, cwd, work.branch ?? ""), ...toolEnv(toolDirs(settings.agent.path)) });
        const log = tail(gate.out, LOG_KEEP);
        const report = readNote(join(notesDir(ctx, work), FILES.testing));
        const template = settings.agent.commitTemplate.replace(":sparkles:", ":white_check_mark:");
        const sha = await commitAll(cwd, commitMessage(template, cardKey(ctx, work), subjectOf(report, `Add tests for ${work.title}`)), copied);
        ctx.db.tx(() => {
          ctx.db.works.addArtifact({ workId: work.id, kind: "test_log", ref: String(gate.code), content: log, runId: run.id });
          if (report) ctx.db.works.addArtifact({ workId: work.id, kind: "test_report", content: report, runId: run.id });
          if (sha) ctx.db.works.addArtifact({ workId: work.id, kind: "commit", ref: sha, content: "testing", runId: run.id });
        });
        if (!gate.ok) return { ok: false, error: `The test command failed (exit ${gate.code}):\n${tail(log, 40)}` };
        return { ok: true, summary: { commit: sha, testMs: gate.ms } };
      },
    },
  };
}
