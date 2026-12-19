// The jobs a work runs after "go" (plan "AI runs → Stages"): moving its cards, its worktree, then Planning,
// Development and Testing in tmux, then Delivery (push, PR, card comments and statuses) in the daemon. Claude writes its notes outside the repo (--add-dir); the daemon commits the code
// itself, undoing any commit Claude made, never committing the files copied in, and runs the test command as the gate.
import { type AgentSpec, readResult, SCRUBBED_ENV, sessionFile, sessionName } from "@factory/agent";
import type { ClickUp, ClickUpCommentBlock } from "@factory/clickup";
import { blockersOf, isTriage, type Job, type Run, type Settings, type Work } from "@factory/core";
import { tracked } from "./footprints.ts";
import type { Db } from "@factory/db";
import {
  addWorktree,
  baseBranch,
  baseRef,
  committedSince,
  commitAll,
  diffStat,
  git,
  headSha,
  hookEnv,
  shell,
  undoCommitsSince,
  WorktreeError,
  worktreesDir,
} from "@factory/git";
import { comparePage, createPr, findLocal, type ImageStore, openPr, originRepo, pushBranch, resolveImages, type Uploader } from "@factory/gh";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cardMarkdown, wrapCard } from "./card-text.ts";
import { deliveryComment } from "./delivery-comment.ts";
import { toolDirs, toolEnv } from "./commands.ts";
import { giveKnowledge, noteCalls } from "./knowledge.ts";
import { type BaseChoice, resolveBase, toStack } from "./deps.ts";
import { writeStackScript } from "./stack.ts";
import type { JobHandler, Verdict } from "./runner.ts";

const TOOLS_READ = "Read,Glob,Grep,Write";
const TOOLS_EDIT = "Read,Edit,Write,Glob,Grep,Bash";
const FILES = { planning: "plan.md", development: "dev-summary.md", testing: "test-report.md" } as const;
const LOG_KEEP = 200;

// `gh`: its path, or null when it isn't on the daemon's PATH. `deny`: rules every run gets (controlRules).
// `images`: where a PR body's local images are uploaded from (@factory/gh). In tests, `upload` stands in for the
// browser and `repoOf` for the GitHub repo origin names.
type Ctx = {
  db: Db;
  clickup: () => Promise<ClickUp>;
  worksDir: string;
  gh: string | null;
  deny: string[];
  images: ImageStore;
  upload?: Uploader;
  repoOf?: (cwd: string) => Promise<string | null>;
  // Where a run's factory-stack script asks the daemon, and its key for a run (stack.ts).
  stack?: { url: string; key: (runId: string) => string };
};

// Words a branch name does without.
const FILLER = new Set(["a", "an", "the", "and", "or", "of", "to", "for", "with", "in", "on", "by", "from", "into", "its", "it"]);
const SLUG_MAX = 24;
// A short branch name from a title: whole words, no filler, at most SLUG_MAX characters ("Pin frontend and backend
// dependencies and add Dependabot" → "pin-frontend-backend").
export function slug(title: string): string {
  let out = "";
  for (const w of title.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!w || FILLER.has(w)) continue;
    const next = out ? `${out}-${w}` : w;
    if (next.length > SLUG_MAX) break;
    out = next;
  }
  return out || title.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, SLUG_MAX) || "work";
}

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
// The setup command again, in a worktree made before it changed: learn may have fixed it after a failure, and the retry
// needs what it makes (a virtualenv, say). A worktree from before setup was recorded runs it once.
async function setupChanged(ctx: Ctx, w: Work, settings: Settings, root: string, cwd: string, run: Run): Promise<void> {
  if (!settings.worktree.setup.trim() || latest(ctx, w, "setup")?.content === settings.worktree.setup) return;
  const s = await shell(settings.worktree.setup, cwd, { ...hookEnv(root, cwd, w.branch ?? ""), ...toolEnv(toolDirs(settings.agent.path)) });
  if (!s.ok) throw new Error(`The setup command failed (exit ${s.code}):\n${tail(s.out, 20)}`);
  ctx.db.works.addArtifact({ workId: w.id, kind: "setup", content: settings.worktree.setup, runId: run.id });
}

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

// Runs the plan's Generate commands in the worktree, outside Claude's sandbox and without factory's tokens, once per
// plan (a marker in the notes names the plan it ran for). What it says goes in Development's prompt. Throws when they
// fail, so the job fails with their output.
async function generate(ctx: Ctx, w: Work, settings: Settings, repoPath: string, cwd: string, runDir: string): Promise<string[]> {
  const plan = latest(ctx, w, "plan");
  const commands = plannedGenerate(plan?.content ?? "");
  if (!plan || !commands) return [];
  const head = ["", "## Generated files", ""];
  if (!settings.agent.generate)
    return [...head, "The plan's Generate commands are for a person to run (the project's settings say factory doesn't). If the files they make aren't here, you're blocked: name those commands."];
  const marker = join(notesDir(ctx, w), "generated-for-plan");
  if (readNote(marker) === plan.id)
    return [...head, "Factory ran the plan's Generate commands before an earlier attempt: the files they made are in the worktree. Don't run them again or write those files by hand."];
  const scrubbed = Object.fromEntries(SCRUBBED_ENV.map((k) => [k, ""]));
  const r = await shell(`set -e\n${commands}`, cwd, { ...scrubbed, ...hookEnv(repoPath, cwd, w.branch ?? ""), ...toolEnv(toolDirs(settings.agent.path)) });
  writeFileSync(join(runDir, "generate.log"), `${commands}\n\n${r.out}\nexit ${r.code}\n`);
  if (!r.ok) throw new Error(`The plan's Generate commands failed (exit ${r.code}):\n${tail(r.out, 40)}`);
  writeFileSync(marker, plan.id);
  return [
    ...head,
    "Factory ran the plan's Generate commands in the worktree before this run, and they exited 0:",
    "",
    "```sh",
    commands,
    "```",
    "",
    "Keep what they made. Don't run them again or write those files by hand. The end of their output:",
    "",
    "```",
    tail(r.out, 20) || "(none)",
    "```",
  ];
}

const STAGE_NAMES = { planning: "Planning", development: "Development", testing: "Testing" } as const;

// The conversation a stage run continues, or null for a new one (docs/WORK_ORDERS.md "Sessions"):
// - Development continues Planning's conversation, then its own last attempt: it keeps what Planning read and why it
//   chose its way, and a retry knows what it tried.
// - Testing continues only its own last attempt, so it checks the change without taking Development's word for it.
// - Planning always starts a new one. So does everything after it: a replan or a new revision queues a new planning
//   job, which starts a new round, and a round never continues one before it.
// Only a run that ended with a result is continued, and only while Claude Code still has its conversation for this
// worktree; otherwise the run before it, or a new conversation.
export function continuedRun(db: Db, w: Work, run: Run, stage: keyof typeof FILES, cwd: string): Run | null {
  if (stage === "planning") return null;
  const jobs = db.jobs.ofWork(w.id);
  const start = jobs.findLastIndex((j) => j.type === "planning");
  const from = stage === "development" ? ["planning", "development"] : ["testing"];
  const runs = jobs
    .slice(Math.max(0, start))
    .filter((j) => from.includes(j.type))
    .flatMap((j) => db.jobs.runs(j.id))
    .filter((r) => r.id !== run.id && r.outcome !== "running")
    .sort((a, b) => b.startedAt - a.startedAt);
  return runs.find((r) => r.sessionId && readResult(r.dir) && existsSync(sessionFile(cwd, r.sessionId))) ?? null;
}

// The start of a continued run's prompt. Claude Code keeps the system prompt the conversation began with, so this
// stage's own instructions and knowledge come here, and say they take over.
function carriedOver(db: Db, from: Run, stage: keyof typeof FILES, systemPrompt: string): string[] {
  const was = db.jobs.get(from.jobId)?.type ?? "an earlier step";
  return [
    `# You're now ${STAGE_NAMES[stage]}`,
    "",
    `This conversation goes on from ${was === stage ? `your last attempt at ${STAGE_NAMES[stage]} (attempt ${from.attempt}, ${from.outcome})` : `${STAGE_NAMES[was as keyof typeof STAGE_NAMES] ?? was}, which is done`}. Keep what you learned in it about the code and the work. From here on, follow the instructions below: they replace the ones this conversation started with.`,
    "",
    "<stage-instructions>",
    systemPrompt.trim(),
    "</stage-instructions>",
    "",
    "---",
    "",
  ];
}

// Your note from `n`, for the next Claude run of the work's stages; it's cleared once given.
function takeNote(ctx: Ctx, w: Work): string[] {
  const note = w.note?.trim();
  if (!note) return [];
  ctx.db.works.setNote(w.id, null);
  return ["", "## A note from the person in charge", "", "They gave it when they started this run. Where it differs from the plan or the instructions above, it goes first.", "", note];
}

function agentSpec(
  ctx: Ctx,
  job: Job,
  run: Run,
  stage: keyof typeof FILES,
  prompt: string,
  cwd: string,
  settings: Settings,
  w: Work,
  projectName: string,
  o: { allow?: string[] } = {},
): AgentSpec {
  const notes = notesDir(ctx, w);
  prompt = [prompt.trimEnd(), ...takeNote(ctx, w), ""].join("\n");
  const model = settings.models[stage];
  const known = giveKnowledge(ctx.db, run, { job: stage, projectId: w.projectId, files: true, scripts: stage !== "planning" });
  const from = continuedRun(ctx.db, w, run, stage, cwd);
  return {
    dir: run.dir,
    cwd,
    title: `WO-${w.number} ${stage} (attempt ${run.attempt})`,
    // The run's own id in the name: a retry after "r" starts again at attempt 1, while the last session may still be open.
    session: sessionName(`fc-${projectName}-wo-${w.number}-${stage}-${run.id.slice(-6)}`),
    prompt: from ? [...carriedOver(ctx.db, from, stage, known.systemPrompt), prompt].join("\n") : prompt,
    systemPrompt: known.systemPrompt,
    ...(from ? { continues: { runId: from.id, copy: false } } : {}),
    path: toolDirs(settings.agent.path),
    claude: {
      ...(from ? { resume: from.sessionId! } : { sessionId: crypto.randomUUID() }),
      model: model.model,
      effort: model.effort,
      tools: stage === "planning" ? TOOLS_READ : TOOLS_EDIT,
      permissionMode: "acceptEdits",
      addDirs: [notes, ...known.dirs],
      settings: stage === "planning" ? { permissions: { deny: ctx.deny } } : agentSettings(settings, [...known.allow, ...(o.allow ?? [])], ctx.deny),
    },
  };
}

// A stacking work's Development: the blockers its branch doesn't hold yet, and the script that has factory merge them.
async function stackSection(ctx: Ctx, w: Work, settings: Settings, root: string, cwd: string, run: Run): Promise<{ text: string[]; allow: string[] }> {
  if (!w.stacks || !ctx.stack) return { text: [], allow: [] };
  const base = settings.git.baseBranch || (await baseBranch(root)) || "main";
  const head = (await git(cwd, "rev-parse", "HEAD")).out.trim();
  const pending = await toStack(ctx.db, w, { root, base, head });
  if (!pending.length) return { text: [], allow: [] };
  mkdirSync(run.dir, { recursive: true, mode: 0o700 });
  const script = writeStackScript(run.dir, ctx.stack.url, run.id, ctx.stack.key(run.id));
  const names = pending.map((x) => `WO-${x.number} (${x.branch})`).join(", ");
  return {
    text: [
      "",
      "## Stacking",
      "",
      `This work builds on works still in review on separate branches. Its branch holds some of them; ${names} still has to be merged in.`,
      `Before your edits, run \`${script}\`: factory merges ${pending.length === 1 ? "that branch" : "those branches"} into this one and says what it did. It's the only way to do it: don't run git merge or other git commands that change the branch yourself.`,
      "If it reports a conflict, factory leaves the branch as it was: write BLOCKED with what it said.",
    ],
    allow: [`Bash(${script})`],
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
// How a Testing report starts when a card's requirement isn't met (prompts/testing.md).
const FAILED = /^#*\s*FAILED:[ \t]*/;
// The plan's last Test plan line (prompts/planning.md): `skip` when the cards' own checks are the whole test.
const TEST_COMMAND = /^[\s>*_-]*`?test command:?`?[*_]*:?\s*`?(run|skip)\b/gim;
// The plan's `## Generate` section (prompts/planning.md): one sh block that makes generated files with the project's
// own tools, such as a lockfile from its Docker image. null when there's none.
// The plan's `## Depends on` section: `- WO-<n>: why` lines ("None" or no section: no dependencies).
export function plannedDeps(plan: string): { number: number; reason: string }[] {
  const m = plan.match(/^##\s+Depends on\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/im);
  if (!m) return [];
  const out = new Map<number, string>();
  for (const line of m[1]!.split("\n")) {
    const d = line.match(/^\s*[-*]\s*\**WO-(\d+)\**\s*[:—–-]?\s*(.*)$/i);
    if (d) out.set(Number(d[1]), d[2]!.trim());
  }
  return [...out].map(([number, reason]) => ({ number, reason }));
}

// Whether `w` builds on `target`, directly or through others.
function dependsOn(all: Work[], w: Work, target: string, seen = new Set<string>()): boolean {
  if (seen.has(w.id)) return false;
  seen.add(w.id);
  return w.deps.some((d) => d.workId === target || dependsOn(all, all.find((x) => x.id === d.workId) ?? { ...w, deps: [] }, target, seen));
}

// For Planning: the works this one builds on, and the other delivered works whose PRs may still be in review.
function dependencyText(ctx: Ctx, w: Work): string[] {
  const all = ctx.db.works.list(w.projectId);
  const line = (x: Work) => `WO-${x.number} “${x.title}” (${x.status}${x.branch ? `, branch ${x.branch}` : ""}${x.prUrl ? `, PR ${x.prUrl}` : ""})`;
  const mine = blockersOf(w, all);
  const review = all.filter((x) => x.id !== w.id && x.status === "delivered" && x.prUrl && !w.deps.some((d) => d.workId === x.id)).slice(0, 20);
  return [
    "",
    "## Blockers",
    "",
    ...(mine.length ? mine.map((b) => `- WO-${b.work.number} “${b.work.title}”: ${b.state}${b.work.branch ? `, branch ${b.work.branch}` : ""}${b.work.prUrl ? `, PR ${b.work.prUrl}` : ""}. ${b.reason}`) : ["None so far."]),
    ...(w.stacks
      ? [
          "",
          "The works above that are in review are on separate branches. You were told to go on anyway: this branch starts from one of them, and Development first has factory merge the others in (a command it's given for that). Plan as if all of them are on this branch.",
        ]
      : []),
    "",
    "## Other works delivered, whose PRs may still be in review",
    "",
    ...(review.length ? review.map((x) => `- ${line(x)}`) : ["None."]),
  ];
}

export function plannedGenerate(plan: string): string | null {
  const section = plan.match(/^##[ \t]+Generate[ \t]*\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/m)?.[1] ?? "";
  return section.match(/```(?:sh|bash|shell)?[ \t]*\n([\s\S]*?)\n[ \t]*```/)?.[1]?.trim() || null;
}
// Whether the project's test command gates the work. A plan that doesn't say keeps the gate.
export const plannedTestCommand = (plan: string) => [...plan.matchAll(TEST_COMMAND)].at(-1)?.[1]?.toLowerCase() !== "skip";

// A few commands on one line.
const short = (commands: string[]) => {
  const first = commands.slice(0, 3).map((c) => `\`${c.replace(/\s+/g, " ").slice(0, 60)}\``);
  return `${first.join(", ")}${commands.length > 3 ? ` and ${commands.length - 3} more` : ""}`;
};

const readNote = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim() : "");

// A note without its first line (the commit subject).
const noteBody = (text: string | null | undefined) => (text ?? "").split("\n").slice(1).join("\n").trim();

// The PR's title and body, from the work and what its stages wrote. Bold labels, no headers, no attribution line.
function prText(ctx: Ctx, w: Work, testCommand: string | null, stacked: { on: Work; base: string } | null = null) {
  const cards = w.cards.map((wc) => ({ wc, card: ctx.db.cards.get(w.projectId, wc.cardId) }));
  const keys = cards.map(({ wc, card }) => card?.customId ?? wc.cardId);
  const title = `${keys.map((k) => `[${k}]`).join(" ")} ${w.title}`.slice(0, 200);
  const pr = stacked ? prNumber(stacked.on.prUrl) : null;
  // A stacking work also holds the other works it builds on that are still in review (merged in by factory-stack).
  const also = stacked && w.stacks ? blockersOf(w, ctx.db.works.list(w.projectId)).filter((b) => b.work.id !== stacked.on.id && b.state === "in review").map((b) => b.work) : [];
  const ref = (x: Pick<Work, "number" | "branch" | "prUrl">) => (prNumber(x.prUrl) ? `#${prNumber(x.prUrl)}` : (x.branch ?? `WO-${x.number}`));
  const body = [
    ...(stacked ? [`Stacked on ${pr ? `#${pr}` : stacked.on.branch} (WO-${stacked.on.number}); retarget to \`${stacked.base}\` once it merges.`, ""] : []),
    ...(also.length ? [`Also holds ${also.map((x) => `${ref(x)} (WO-${x.number})`).join(", ")}, merged in by factory: merge ${[...also, stacked!.on].map(ref).join(" and ")} first.`, ""] : []),
    w.summary,
    "",
  ];
  for (const { wc, card } of cards) {
    body.push(`**${[`[${card?.customId ?? wc.cardId}]`, card?.name].filter(Boolean).join(" ")}**`);
    if (card?.url) body.push(`- ${card.url}`);
    if (wc.part) body.push(`- This PR does only this part: ${wc.part}`);
    body.push("");
  }
  const dev = noteBody(latest(ctx, w, "dev_summary")?.content);
  if (dev) body.push("**Changes**", "", dev, "");
  const tests = noteBody(latest(ctx, w, "test_report")?.content);
  body.push("**Tests**", "", ...(tests ? [tests, ""] : []), ...(testCommand ? [`- \`${testCommand}\` passed in the work's worktree.`] : []));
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

// A comment on the cards about what a work builds on or waits for, from factory, once per card for the same text.
export const blockerComment = (text: string): ClickUpCommentBlock[] => [
  { text: FACTORY_MARK, attributes: { bold: true } },
  { text: ` ${text} ` },
  { text: "(Automated comment from factory.)", attributes: { italic: true } },
  { text: "\n", attributes: {} },
];
async function commentOnCards(ctx: Ctx, w: Work, job: Job, run: Run, text: string): Promise<void> {
  const api = (await ctx.clickup()).api;
  const cu = tracked(api, ctx.db, { projectId: w.projectId, workId: w.id, jobId: job.id, runId: run.id });
  for (const wc of w.cards) {
    if (!(await api.getComments(wc.cardId)).some((c) => (c.comment_text ?? "").startsWith(FACTORY_MARK) && (c.comment_text ?? "").includes(text))) {
      await cu.addComment(wc.cardId, blockerComment(text));
    }
  }
}
const prNumber = (url: string | null) => url?.match(/\/pull\/(\d+)/)?.[1] ?? null;
const builtOnText = (w: Work, on: Work) =>
  `WO-${w.number} is built on WO-${on.number}'s branch ${on.branch}${on.prUrl ? ` (${on.prUrl})` : ""}, still in review: merge that one first.`;

// Where the work's branch starts; when it waits or is blocked, the cards hear why and the job reports it, so the
// dispatcher parks the work (not a failure: nothing to retry until the other works move).
async function chooseBase(ctx: Ctx, w: Work, job: Job, run: Run, root: string, base: string): Promise<BaseChoice> {
  const choice = await resolveBase(ctx.db, w, { root, base, gh: ctx.gh });
  if (choice.kind !== "base") await commentOnCards(ctx, w, job, run, `${choice.why}.`);
  else if (choice.on) await commentOnCards(ctx, w, job, run, builtOnText(w, choice.on));
  return choice;
}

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
        const choice = await chooseBase(ctx, work, job, run, root, base);
        if (choice.kind !== "base") return { ok: true, summary: { blocked: choice.why } };
        const ref = choice.ref;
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
          // What setup ran here, so a later change to it runs in this worktree too (setupChanged).
          ctx.db.works.addArtifact({ workId: work.id, kind: "setup", content: settings.worktree.setup, runId: run.id });
          ctx.db.works.addArtifact({ workId: work.id, kind: "branch", ref: branch, runId: run.id });
          ctx.db.works.addArtifact({ workId: work.id, kind: "worktree", ref: path, content: JSON.stringify(copied), runId: run.id });
        });
        const sha = await git(path, "rev-parse", "HEAD");
        if (!latest(ctx, work, "base_sha")) {
          ctx.db.works.addArtifact({ workId: work.id, kind: "base_sha", ref: sha.out, runId: run.id });
          ctx.db.works.addArtifact({ workId: work.id, kind: "base_branch", ref: choice.branch, runId: run.id });
        }
        mkdirSync(notesDir(ctx, work), { recursive: true, mode: 0o700 });
        return { ok: true, summary: { branch, ms } };
      },
    },

    // After Planning: the branch moves onto what the plan's dependencies call for, before Development starts on it.
    base: {
      kind: "shell",
      async run(job, run) {
        const { work, project, settings } = load(ctx, job);
        const { cwd, base: baseSha } = checkout(ctx, work);
        const base = settings.git.baseBranch || (await baseBranch(project.repoPath));
        if (!base) return { ok: false, error: "The base branch is unknown: set it in settings" };
        const choice = await chooseBase(ctx, work, job, run, project.repoPath, base);
        if (choice.kind !== "base") return { ok: true, summary: { blocked: choice.why } };
        const was = latest(ctx, work, "base_branch")?.ref ?? base;
        if (choice.branch === was) return { ok: true, summary: { base: was } };
        const ahead = (await git(cwd, "rev-list", "--count", `${baseSha}..HEAD`)).out.trim();
        if (ahead === "0") {
          const r = await git(cwd, "reset", "--keep", choice.ref);
          if (!r.ok) return { ok: false, final: true, error: `Couldn't move the branch onto ${choice.branch}:\n${tail(r.out, 20)}` };
        } else {
          const r = await git(cwd, "rebase", "--onto", choice.ref, baseSha);
          if (!r.ok) {
            await git(cwd, "rebase", "--abort");
            return { ok: false, final: true, error: `The work's commits don't rebase cleanly onto ${choice.branch}:\n${tail(r.out, 20)}` };
          }
        }
        const sha = (await git(cwd, "rev-parse", choice.ref)).out.trim();
        ctx.db.tx(() => {
          ctx.db.works.addArtifact({ workId: work.id, kind: "base_sha", ref: sha, runId: run.id });
          ctx.db.works.addArtifact({ workId: work.id, kind: "base_branch", ref: choice.branch, runId: run.id });
        });
        return { ok: true, summary: { base: choice.branch, from: was } };
      },
    },

    // A work that can't start yet: its cards hear what it waits for.
    "tracker.blocked": {
      kind: "shell",
      async run(job, run) {
        const { work } = load(ctx, job);
        const why = String(job.payload.why ?? "");
        if (why) await commentOnCards(ctx, work, job, run, `${why}.`);
        return { ok: true, summary: { cards: work.cards.length } };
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
        const defaultBase = settings.git.baseBranch || (await baseBranch(project.repoPath));
        if (!defaultBase) return { ok: false, error: "The base branch is unknown: set it in settings" };
        // Stacked on another work's branch, as the base job left it.
        const baseName = latest(ctx, work, "base_branch")?.ref ?? defaultBase;
        const stackedOn = baseName === defaultBase ? null : (ctx.db.works.list(work.projectId).find((x) => x.branch === baseName) ?? null);

        await pushBranch(cwd, branch);
        let url = await openPr(ctx.gh, cwd, branch);
        if (!url) {
          const { title, body } = prText(ctx, work, plannedTestCommand(latest(ctx, work, "plan")?.content ?? "") ? settings.agent.testCommand : null, stackedOn && { on: stackedOn, base: defaultBase });
          // The local images the reports point at (proof of work) are uploaded through the PR's compare page first.
          const repo = await (ctx.repoOf ?? originRepo)(cwd);
          const page = repo ? comparePage(repo, baseName, branch) : null;
          if (!page && findLocal(body, cwd).images.length) return { ok: false, error: "The PR has images to upload, but origin isn't a GitHub repo" };
          const withImages = page ? await resolveImages(body, cwd, page, ctx.images, ctx.upload) : body;
          url = await createPr(ctx.gh, cwd, { base: baseName, head: branch, title, body: withImages, draft: settings.delivery.draftPr });
        }
        ctx.db.tx(() => {
          ctx.db.works.setPr(work.id, url);
          if (latest(ctx, work, "pr")?.ref !== url) ctx.db.works.addArtifact({ workId: work.id, kind: "pr", ref: url, runId: run.id });
        });

        const api = (await ctx.clickup()).api;
        const cu = tracked(api, ctx.db, { projectId: work.projectId, workId: work.id, jobId: job.id, runId: run.id });
        const moved: string[] = [];
        // The work as it is now (its budget follows its cards), and what its runs cost, for the comment.
        const now = ctx.db.works.get(work.id) ?? work;
        const jobs = ctx.db.jobs.ofWork(work.id).map((j) => ({ ...j, runs: ctx.db.jobs.runs(j.id) }));
        const card = (id: string) => ctx.db.cards.get(work.projectId, id);
        for (const wc of work.cards) {
          const comments = await api.getComments(wc.cardId);
          const built = stackedOn ? ` Built on WO-${stackedOn.number}${stackedOn.prUrl ? ` (${stackedOn.prUrl})` : ""}: merge that one first.` : "";
          const head = `Pull request for WO-${work.number} (${work.title}): ${url}${built}`;
          if (!comments.some((c) => c.comment_text.includes(url))) await cu.addComment(wc.cardId, deliveryComment({ work: now, head, cardId: wc.cardId, card, jobs }));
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
          ...dependencyText(ctx, work),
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
        const deps = plannedDeps(plan);
        const all = ctx.db.works.list(work.projectId);
        const resolved: { workId: string; reason: string }[] = [];
        for (const d of deps) {
          const on = all.find((x) => x.number === d.number);
          if (!on || on.id === work.id || on.status === "cancelled") return { ok: false, error: `The plan depends on WO-${d.number}, which isn't another open or delivered work` };
          if (dependsOn(all, on, work.id)) return { ok: false, error: `The plan depends on WO-${d.number}, which depends on this work` };
          resolved.push({ workId: on.id, reason: d.reason });
        }
        ctx.db.tx(() => {
          ctx.db.works.addArtifact({ workId: work.id, kind: "plan", content: plan, runId: run.id });
          ctx.db.works.setDeps(work.id, "planning", resolved);
        });
        return { ok: true };
      },
    },

    development: {
      async prepare(job, run) {
        const { work, project, settings } = load(ctx, job);
        const { cwd } = checkout(ctx, work);
        await setupChanged(ctx, work, settings, project.repoPath, cwd, run);
        mkdirSync(run.dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(run.dir, "head.txt"), await headSha(cwd));
        const summaryFile = join(notesDir(ctx, work), FILES.development);
        // The last attempt's, which may say it was blocked.
        rmSync(summaryFile, { force: true });
        const generated = await generate(ctx, work, settings, project.repoPath, cwd, run.dir);
        const stack = await stackSection(ctx, work, settings, project.repoPath, cwd, run);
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
          ...generated,
          ...stack.text,
          ...commandsNote(settings, "development"),
          ...retryNote(job, run),
          "",
        ].join("\n");
        return agentSpec(ctx, job, run, "development", prompt, cwd, settings, work, project.name, { allow: stack.allow });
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
        const plan = latest(ctx, work, "plan")?.content ?? "";
        const gated = plannedTestCommand(plan);
        if (gated && !settings.agent.testCommand.trim()) throw new Error("The plan runs the test command, and none is set (settings → Commands)");
        await setupChanged(ctx, work, settings, project.repoPath, cwd, run);
        mkdirSync(run.dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(run.dir, "head.txt"), await headSha(cwd));
        const reportFile = join(notesDir(ctx, work), FILES.testing);
        // The last attempt's, which may say a check failed.
        rmSync(reportFile, { force: true });
        const prompt = [
          `# Test WO-${work.number}: ${work.title}`,
          "",
          gated
            ? `The plan wants the project's test command as well: \`${settings.agent.testCommand}\`. Factory runs it again as the gate.`
            : "The plan says the cards' checks are the whole test: don't run the project's test command.",
          `Write the report to: ${reportFile}`,
          "",
          "## Cards",
          "",
          cardsText(ctx, work),
          "",
          "## Plan",
          "",
          plan || "(no plan)",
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
        const report = readNote(join(notesDir(ctx, work), FILES.testing));
        if (!report) return { ok: false, error: `Testing didn't write ${FILES.testing}` };
        // A requirement of the cards isn't met. What it changed stays in the worktree, uncommitted, for the next attempt.
        const failedCheck = report.match(FAILED);
        if (failedCheck) {
          ctx.db.works.addArtifact({ workId: work.id, kind: "test_report", content: report, runId: run.id });
          // Commands it was refused: retrying ends the same, so the dispatcher plans again without them.
          const refused = r.result?.refused ?? [];
          return { ok: false, error: `A check failed: ${report.slice(failedCheck[0].length).trim() || "it didn't say which"}`, ...(refused.length ? { refused } : {}) };
        }
        // The gate: the project's test command, run by the daemon, when the plan says the change needs it.
        const gate = plannedTestCommand(latest(ctx, work, "plan")?.content ?? "")
          ? await shell(settings.agent.testCommand, cwd, { ...hookEnv(project.repoPath, cwd, work.branch ?? ""), ...toolEnv(toolDirs(settings.agent.path)) })
          : null;
        const log = gate ? tail(gate.out, LOG_KEEP) : "";
        const template = settings.agent.commitTemplate.replace(":sparkles:", ":white_check_mark:");
        const sha = await commitAll(cwd, commitMessage(template, cardKey(ctx, work), subjectOf(report, `Add tests for ${work.title}`)), copied);
        ctx.db.tx(() => {
          if (gate) ctx.db.works.addArtifact({ workId: work.id, kind: "test_log", ref: String(gate.code), content: log, runId: run.id });
          ctx.db.works.addArtifact({ workId: work.id, kind: "test_report", content: report, runId: run.id });
          if (sha) ctx.db.works.addArtifact({ workId: work.id, kind: "commit", ref: sha, content: "testing", runId: run.id });
        });
        // 126 and 127: the shell couldn't run it at all, so trying again as things are ends the same.
        if (gate && !gate.ok) {
          const missing = gate.code === 126 || gate.code === 127;
          const head = missing ? `The test command can't run here (exit ${gate.code}): is it installed, and does the plan need it?` : `The test command failed (exit ${gate.code}):`;
          return { ok: false, error: `${head}\n${tail(log, 40)}`, final: missing };
        }
        return { ok: true, summary: { commit: sha, testMs: gate?.ms ?? null } };
      },
    },
  };
}
