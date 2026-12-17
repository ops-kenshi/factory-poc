// The main screen (plan "TUI → Main screen"), in the look of docs/tui-theme.md:
//
//   [1] Project          │ [0] Card            Overview
//   [2] Jobs             │  pill · title · meta
//   [3] Works            │
//   [4] Cards            │
//                        │  ├────────────┤
//                        │  details
//   keys                                  [ project · synced 2m ago ]
//
// Both lists are live: they reload on the daemon's events (SSE).
import { attachArgv, listSessions } from "@factory/agent";
import {
  type Artifact,
  type Card,
  type CardComment,
  type CommentLine,
  type FactoryEvent,
  type AllowChoice,
  type Job,
  type Project,
  AGENT_JOB_TYPES,
  KNOWLEDGE_JOB_TYPES,
  type Run,
  type RunPrompt,
  type Settings,
  type Stage,
  STEPS,
  type Step,
  type SyncResult,
  type SyncState,
  intakeStatuses,
  type Work,
  type WorkStatus,
} from "@factory/core";
import {
  Bar,
  cellSize,
  decodeImage,
  dimSeg,
  fitImage,
  type ActionId,
  keymap,
  rowsOf,
  askFullKeys,
  allowPassthrough,
  type ImageSlot,
  ImageSlots,
  KittyImages,
  kittyTerminal,
  sessionWriter,
  keys,
  markSeg,
  Modals,
  Panel,
  pill,
  pillColor,
  plain,
  type Row,
  RowList,
  type Seg,
  shortDuration,
  styled,
  theme,
  tildify,
  timeCell,
  wrapSegs,
} from "@factory/tui-kit";
import { BoxRenderable, type KeyEvent, type NativeImage, TextRenderable } from "@opentui/core";
import { homedir } from "node:os";
import { jobName, jobTitle as jobTitleOf, ongoing } from "./jobs.ts";
import { onboard } from "./onboarding.ts";
import { editSettings } from "./settings-page.ts";
import type { Screen, ScreenContext, Target } from "./shell.ts";

type Focus = "project" | "jobs" | "works" | "cards" | "detail";
// A run with what its end reported (grouping's counts, a stage's commit…).
type RunView = Run & { summary?: Record<string, unknown> };
type JobView = Job & { runs: RunView[] };
type WorkView = { work: Work; jobs: JobView[]; artifacts: (Omit<Artifact, "content"> & { size: number })[] };
const WORK_TABS_DETAIL = ["Overview", "Log", "Plan"];
const JOB_TABS_DETAIL = ["Overview", "Log"];
// A Claude job's: also what it was given.
const CLAUDE_JOB_TABS_DETAIL = ["Overview", "Log", "Prompt"];
// A comment's rich text as ClickUp has it, line by line (its bold, italic, code, links, lists, headers, quotes).
function commentRows(lines: CommentLine[]): Seg[][] {
  let n = 0;
  return lines.map((l) => {
    n = l.list === "ordered" ? n + 1 : 0;
    const lead: Seg[] = [];
    if (l.list) {
      const mark = l.list === "ordered" ? `${n}.` : l.list === "checked" ? "☑" : l.list === "unchecked" ? "☐" : "•";
      lead.push({ text: `${"  ".repeat(l.indent ?? 0)}${mark} `, fg: theme.dim });
    }
    if (l.quote) lead.push({ text: "│ ", fg: theme.dim });
    const spans = l.spans.map(
      (s): Seg => ({
        text: plain(s.text),
        bold: s.bold || !!l.header || undefined,
        italic: s.italic || undefined,
        strike: s.strike || undefined,
        underline: s.link ? true : undefined,
        fg: s.code || l.code ? theme.dim : undefined,
      }),
    );
    return [...lead, ...spans];
  });
}

// Marks a row the detail panel draws a separator on (Panel.textRules).
const RULE = "\u0000rule";
// Marks a row a picture is drawn over: `${PICTURE}<slot>` (setDetails).
const PICTURE = "\u0000picture:";
// Rows setDetails leaves as they are (not wrapped): a rule or a picture's.
const marker = (l: Seg[]) => l[0]?.text.startsWith("\u0000") ?? false;
// Pictures kept decoded at most (the oldest go first, never the open card's).
const PICTURES_KEPT = 40;

// ---------- jobs ----------

const lastRunOf = (j: JobView): RunView | null => [...j.runs].sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
const JOB_PILL = { queued: "pending", leased: "running", waiting: "waiting", succeeded: "done", failed: "failed", cancelled: "gone" } as const;
// The Jobs panel's tabs: what's still to finish (queued, running, waiting to retry), and what's done.
const JOB_TABS = ["Pending", "Finished"];
// How many rows the Jobs panel shows while it isn't focused.
const JOBS_COMPACT = 4;

function jobMark(j: Job): Row["mark"] {
  switch (j.state) {
    case "leased":
      return (n: number) => markSeg("running", n);
    case "queued":
      return markSeg("pending");
    case "waiting":
      return markSeg("waiting");
    case "succeeded":
      return markSeg("done");
    case "failed":
      return markSeg("failed");
    default:
      return markSeg("gone");
  }
}

const JOB_STATE = { queued: "queued", leased: "running", waiting: "retry soon", succeeded: "done", failed: "failed", cancelled: "cancelled" } as const;

// What a finished job did, in a few words (grouping's counts); null when its state says it all.
function jobResult(j: JobView): string | null {
  const s = lastRunOf(j)?.summary ?? {};
  if (j.type === "work-creation" && j.state === "succeeded" && typeof s.works === "number") {
    return `${s.works} work${s.works === 1 ? "" : "s"} · ${s.needsHuman ?? 0} need info · ${s.ignored ?? 0} ignored`;
  }
  if (j.type === "learn" && j.state === "succeeded") {
    const n = ["added", "edited", "confirmed", "settings"].reduce((sum, k) => sum + Number(s[k] ?? 0), 0);
    return n ? `${n} learned` : "nothing new";
  }
  if (j.type === "prune" && j.state === "succeeded" && typeof s.archived === "number") return `${s.archived} archived · ${s.merged ?? 0} merged · ${s.edited ?? 0} edited`;
  return null;
}
// The row's label: the result, else the state when the mark doesn't show it.
const jobLabel = (j: JobView) => jobResult(j) ?? (j.state === "leased" || j.state === "succeeded" ? "" : JOB_STATE[j.state]);

// ✓ Planning 4m ─ / Development 3m ─ · Testing ─ · Delivery
function stageStrip(stages: Stage[]): Seg[] {
  const out: Seg[] = [];
  stages.forEach((s, i) => {
    if (i > 0) out.push(dimSeg(" ─ "));
    const name = s.name[0]!.toUpperCase() + s.name.slice(1);
    const took = s.startedAt ? shortDuration((s.finishedAt ?? Date.now()) - s.startedAt) : "";
    if (s.state === "passed") out.push({ text: "✓ ", fg: theme.focus, bold: true }, { text: name }, dimSeg(took ? ` ${took}` : ""));
    else if (s.state === "running") out.push(markSeg("running", Math.floor(Date.now() / 150)), { text: ` ${name}`, bold: true }, dimSeg(` ${took}`));
    else if (s.state === "failed") out.push({ text: "✗ ", fg: theme.failure, bold: true }, { text: name, fg: theme.failure });
    else out.push(dimSeg(`· ${name}`));
  });
  return out;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const ago = (ms: number) => `${shortDuration(Date.now() - ms)} ago`;
// Events that change what the Cards panel shows.
const RELOAD_ON = new Set([
  "card.upserted",
  "card.gone",
  "sync.finished",
  "sync.failed",
  "settings.changed",
  "project.created",
  "job.enqueued",
  "job.succeeded",
  "job.failed",
  "job.retry_scheduled",
  "run.started",
  "run.succeeded",
  "run.failed",
  "work.created",
]);

// Works tabs: which statuses each shows.
const WORK_TABS: { name: string; statuses: WorkStatus[] }[] = [
  { name: "Pending", statuses: ["pending"] },
  { name: "Active", statuses: ["active", "waiting"] },
  { name: "Done", statuses: ["delivered", "cancelled"] },
];
const WORK_PILL = { pending: "pending", active: "running", waiting: "waiting", delivered: "done", cancelled: "gone" } as const;

function workMark(s: WorkStatus): Row["mark"] {
  switch (s) {
    case "active":
      return (n: number) => markSeg("running", n);
    case "waiting":
      return markSeg("waiting");
    case "delivered":
      return markSeg("done");
    case "cancelled":
      return markSeg("gone");
    default:
      return undefined;
  }
}

// The step a card's status maps to in this project's settings, if any.
const stepOf = (s: Settings | null, status: string): Step | null =>
  s ? (STEPS.find((st) => s.statuses[st]?.toLowerCase() === status.toLowerCase()) ?? null) : null;

const STEP_PILL = { "ready for ai": "pending", "ai working": "running", "ready for human": "waiting", complete: "done" } as const;

function cardMark(step: Step | null): Row["mark"] {
  switch (step) {
    case "ready for ai":
      return { text: "•", fg: theme.pending };
    case "ai working":
      return (n: number) => markSeg("running", n);
    case "ready for human":
      return markSeg("waiting");
    case "complete":
      return markSeg("done");
    default:
      return undefined;
  }
}

export function mountScreen({ renderer, client, config, parent, session, cwd, quit }: ScreenContext): Screen {
  // ---------- layout ----------
  const root = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", height: "100%" });
  const body = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const left = new BoxRenderable(renderer, { flexDirection: "column", width: "42%", minWidth: 34, maxWidth: 72, flexShrink: 0 });
  // Like lazygit's Status panel: one row, the project you're on; enter switches.
  const projectP = new Panel(renderer, { name: "Project", key: "1", box: { height: 3, flexShrink: 0 } });
  const projectLine = new TextRenderable(renderer, { content: "", paddingX: 1, wrapMode: "none" });
  projectP.add(projectLine);
  // Pending or finished jobs, a few rows; it grows when focused.
  const jobsP = new Panel(renderer, { name: "Jobs", key: "2", tabs: JOB_TABS, box: { height: 3, flexShrink: 0 } });
  const jobList = new RowList(renderer);
  jobsP.add(jobList.node);
  jobsP.scrollsWith(jobList);
  const worksP = new Panel(renderer, { name: "Works", key: "3", tabs: WORK_TABS.map((t) => t.name), box: { flexGrow: 1 } });
  const works = new RowList(renderer);
  worksP.add(works.node);
  worksP.scrollsWith(works);
  const cardsP = new Panel(renderer, { name: "Cards", key: "4", tabs: ["Unassigned", "Needs info", "All"], box: { flexGrow: 3 } });
  const cards = new RowList(renderer);
  cardsP.add(cards.node);
  cardsP.scrollsWith(cards);
  left.add(projectP.node);
  left.add(jobsP.node);
  left.add(worksP.node);
  left.add(cardsP.node);

  // flexBasis 0: the detail takes the room left, instead of growing to its longest unwrapped line.
  const detailP = new Panel(renderer, { name: "Card", key: "0", tabs: ["Overview"], box: { flexGrow: 1, flexBasis: 0, minWidth: 0 } });
  const header = new TextRenderable(renderer, { content: "", flexShrink: 0, paddingX: 1, wrapMode: "none" });
  const details = new TextRenderable(renderer, { content: "", flexGrow: 1, paddingX: 1, wrapMode: "word" });
  detailP.add(header);
  detailP.add(detailP.rule());
  detailP.add(details);
  // Comments' pictures, in the rows renderComments leaves for them: as Kitty placeholders (text) where the terminal
  // does Kitty graphics, as cards does, which also works inside tmux; else drawn by OpenTUI over those rows (Sixel or
  // half cells). FACTORY_IMAGES=kitty or =opentui picks one.
  const useKitty = process.env.FACTORY_IMAGES === "kitty" || (process.env.FACTORY_IMAGES !== "opentui" && kittyTerminal(renderer));
  if (useKitty) allowPassthrough();
  const kitty = useKitty ? new KittyImages(sessionWriter(renderer), !!process.env.TMUX) : null;
  const slots = new ImageSlots(renderer, detailP.node);

  body.add(left);
  body.add(detailP.node);
  const bar = new Bar(renderer);
  root.add(body);
  root.add(bar.node);
  parent.add(root);
  const modals = new Modals(renderer, root);

  // ---------- state ----------
  let projects: Project[] = [];
  let project: Project | null = null;
  let settings: Settings | null = null;
  let allCards: Card[] = [];
  let allWorks: Work[] = [];
  let jobs: JobView[] = [];
  // What the detail panel shows: the last list moved in.
  let detailOf: "card" | "work" | "job" = "card";
  // The selected work's jobs and artifacts, and what its Log and Plan tabs show.
  let workView: WorkView | null = null;
  let logLines: string[] = [];
  let planText = "";
  // A work just acted on (go, cancel, retry): the list follows it to its new tab until you move yourself.
  let followWork: string | null = null;
  let sync: SyncState | null = null;
  let connected = true;
  let syncing = false;
  let note = "";
  let focus: Focus = "cards";
  let lastLeft: Exclude<Focus, "detail"> = "cards";
  // The selected job's Log tab.
  let jobLog: string[] = [];
  // The selected job's last run's prompt (its Prompt tab), by run: it doesn't change.
  let jobPrompt: { runId: string; got: RunPrompt } | { runId: string; error: string } | null = null;
  // Cards' comments, read when a card is selected (like cards: browsing a card gets its count), kept per card until
  // it changes (its dateUpdated) or the Comments tab is opened again. `scroll`: the first row shown.
  const comments = new Map<string, { at: number; list: CardComment[] } | { at: number; error: string }>();
  const loadingComments = new Set<string>();
  let commentTimer: ReturnType<typeof setTimeout> | null = null;
  // Comments' pictures, by `${card}:${key}`: decoded, or why not (downloaded through the daemon).
  const pictures = new Map<string, { image: NativeImage } | { error: string } | "loading">();
  // The pictures the comments being drawn place (slot id → image and size), for setDetails.
  let placing = new Map<string, { image: NativeImage; columns: number; rows: number }>();
  // Where the detail panel's text is scrolled to (J/K, or j/k in it): its first row, or null for where it starts by
  // itself (the top; the end for a log, which follows new output).
  let detailScroll: number | null = null;
  let detailFirst = 0;
  let detailMax = 0;
  const follow = new AbortController();

  // The statuses grouping takes cards from: the triage ones and "ready for ai".
  const intake = () => (settings ? intakeStatuses(settings) : []);
  const shownCards = () => {
    const from = intake().map((s) => s.toLowerCase());
    const list = allCards.filter((c) => !c.goneAt);
    if (cardsP.tab === 0) return list.filter((c) => from.includes(c.status.toLowerCase()) && c.workNumber === null && c.triage !== "needs_human");
    if (cardsP.tab === 1) return list.filter((c) => c.triage === "needs_human");
    return list;
  };
  const cardById = (id: string) => allCards.find((c) => c.id === id);
  // The newest work-creation job, if any.
  const grouping = () => jobs.find((j) => j.type === "work-creation");

  // ---------- drawing ----------
  const renderCards = () => {
    const list = shownCards().sort((a, b) => b.dateUpdated - a.dateUpdated);
    cards.empty = !project
      ? "No project yet."
      : cardsP.tab === 0
        ? intake().length
          ? `No cards in ${intake().map((s) => `“${s}”`).join(", ")} waiting for a work.`
          : `Set the “ready for ai” status in settings (${keymap.say("factory.settings")}).`
        : cardsP.tab === 1
          ? "No card lacks information."
          : sync?.lastFinishedAt
            ? "The folder has no cards."
            : "The first sync is running…";
    cards.setRows(
      list.map((c) => ({
        id: c.id,
        time: () => timeCell("finished", Date.now() - c.dateUpdated),
        title: c.customId ? `${c.customId} ${c.name}` : c.name,
        label: cardsP.tab === 2 ? { text: c.workNumber ? `WO-${c.workNumber} · ${c.status}` : c.status } : undefined,
        mark: c.triage === "needs_human" ? markSeg("waiting") : cardMark(stepOf(settings, c.status)),
      })),
    );
    cardsP.footer = list.length ? `${list.length} card${list.length === 1 ? "" : "s"}` : "";
    renderDetail();
  };

  const renderWorks = () => {
    const followed = followWork ? allWorks.find((w) => w.id === followWork) : undefined;
    if (followed) {
      const at = WORK_TABS.findIndex((t) => t.statuses.includes(followed.status));
      if (at >= 0 && at !== worksP.tab) worksP.setTab(at);
    }
    const tab = WORK_TABS[worksP.tab]!;
    const list = allWorks.filter((w) => tab.statuses.includes(w.status));
    // Pending: what to do first on top (grouping numbers works in that order). The other tabs: newest first.
    if (worksP.tab === 0) list.sort((a, b) => a.number - b.number);
    const g = grouping();
    works.empty = !project
      ? "No project yet."
      : g && (g.state === "leased" || g.state === "queued")
        ? "Grouping ready-for-ai cards into works…"
        : worksP.tab === 0
          ? `No pending works. Ready-for-ai cards are grouped after each sync; ${keymap.say("factory.regroup")} regroups.`
          : `No ${tab.name.toLowerCase()} works.`;
    works.setRows(
      list.map((w) => ({
        id: w.id,
        time: w.status === "pending" ? timeCell("not-run") : () => timeCell("finished", Date.now() - w.updatedAt),
        title: `WO-${w.number} ${w.title}`,
        label: { text: `${w.cards.length} card${w.cards.length === 1 ? "" : "s"}${w.cardChanged ? " · changed" : ""}` },
        mark: workMark(w.status),
      })),
    );
    worksP.footer = list.length ? `${list.length} of ${allWorks.length}` : "";
    if (followed) {
      detailOf = "work";
      works.select(followed.id);
    }
  };

  const workNumber = (id: string | null) => (id ? allWorks.find((w) => w.id === id)?.number : undefined);
  const jobTitle = (j: JobView) => jobTitleOf(j, workNumber(j.workId));

  const renderJobs = () => {
    const open = focus === "jobs";
    const pending = jobsP.tab === 0;
    const list = jobs.filter((j) => ongoing(j) === pending);
    jobList.empty = !project ? "No project yet." : pending ? "Nothing pending." : "No finished jobs yet.";
    jobList.setRows(
      list.map((j) => {
        const run = lastRunOf(j);
        return {
          id: j.id,
          time:
            j.state === "leased" && run
              ? () => timeCell("running", Date.now() - run.startedAt)
              : j.state === "queued" || j.state === "waiting"
                ? timeCell("not-run")
                : () => timeCell("finished", Date.now() - (run?.finishedAt ?? j.updatedAt)),
          title: jobTitle(j),
          label: { text: jobLabel(j), fg: j.state === "failed" ? theme.failure : j.state === "waiting" ? theme.waiting : undefined },
          mark: jobMark(j),
        };
      }),
    );
    jobsP.footer = list.length ? `${list.length} ${pending ? "pending" : "recent"}` : "";
    if (!open) jobsP.node.height = Math.max(1, Math.min(list.length, JOBS_COMPACT)) + 2;
  };

  const selectedJob = () => jobs.find((j) => j.id === jobList.selected?.id) ?? null;

  const renderJob = (j: JobView) => {
    detailP.name = "Job";
    const tabs = AGENT_JOB_TYPES.includes(j.type) ? CLAUDE_JOB_TABS_DETAIL : JOB_TABS_DETAIL;
    if (detailP.tabs !== tabs) {
      // Same tab on another job, where it has it.
      const keep = detailP.tabs === JOB_TABS_DETAIL || detailP.tabs === CLAUDE_JOB_TABS_DETAIL ? detailP.tab : 0;
      detailP.tabs = tabs;
      detailP.tab = keep < tabs.length ? keep : 0;
    }
    const run = lastRunOf(j);
    const claude = j.runs.some((r) => r.tmuxSession);
    if (detailP.tab === 2) return renderJobPrompt(j);
    if (detailP.tab === 1) {
      header.content = styled([{ text: plain(jobTitle(j)), bold: true }, dimSeg(`  ${run ? `attempt ${run.attempt} · ${run.outcome}` : "no runs yet"}`)]);
      setDetails(
        jobLog.length ? jobLog.map((l) => [{ text: plain(l) }]) : [[dimSeg(claude ? "No output yet." : "This job runs in the daemon: it has no Claude output.")]],
        { tail: true },
      );
      return;
    }
    header.content = styled([
      ...pill(JOB_STATE[j.state][0]!.toUpperCase() + JOB_STATE[j.state].slice(1), pillColor(JOB_PILL[j.state])),
      { text: " " },
      { text: plain(jobTitle(j)), bold: true },
      dimSeg(`  attempt ${j.attempts} of ${j.maxAttempts} · made ${ago(j.createdAt)}`),
    ]);
    const row = (k: string, v: Seg[]): Seg[] => [dimSeg(k.padEnd(12)), ...v];
    const lines: Seg[][] = [];
    const n = workNumber(j.workId);
    if (n) lines.push(row("Work", [{ text: plain(`WO-${n} ${allWorks.find((w) => w.id === j.workId)?.title ?? ""}`) }]));
    const result = jobResult(j);
    if (result) lines.push(row("Result", [{ text: result, bold: true }]));
    lines.push(row("Kind", [{ text: claude ? "Claude session" : "in the daemon" }]));
    if (run?.model) lines.push(row("Model", [{ text: plain(run.model) }]));
    if (j.lastError) lines.push([], [{ text: j.state === "waiting" ? "Failed, trying again soon:" : "Last error:", fg: j.state === "failed" ? theme.failure : theme.waiting }], [dimSeg(plain(j.lastError.split("\n")[0]!.slice(0, 300)))]);
    if (j.runs.length) {
      lines.push([], [dimSeg("Runs")]);
      for (const r of [...j.runs].sort((a, b) => a.attempt - b.attempt)) {
        const took = shortDuration((r.finishedAt ?? Date.now()) - r.startedAt);
        const cost = r.costUsd ? ` · $${r.costUsd.toFixed(3)}` : "";
        lines.push([
          { text: `  #${r.attempt} ` },
          { text: r.outcome, fg: r.outcome === "succeeded" ? theme.focus : r.outcome === "running" ? theme.running : r.outcome === "failed" || r.outcome === "lost" ? theme.failure : theme.dim },
          dimSeg(`  ${took}${cost}${r.tmuxSession ? `  ${r.tmuxSession}` : ""}`),
        ]);
      }
    }
    lines.push([]);
    if (claude) lines.push([dimSeg(`${keymap.say("factory.detail")}, then ${keymap.say("factory.tab-next")} for its Log and Prompt. ${keymap.say("factory.attach")} attaches to its tmux session while it runs, and for 10 minutes after it ends.`)]);
    if (j.state === "failed") lines.push([dimSeg("r runs it again.")]);
    setDetails(lines);
  };

  // What Claude was given: the prompt, then (under a rule) the system prompt, as written for its last run.
  const renderJobPrompt = (j: JobView) => {
    const run = lastRunOf(j);
    header.content = styled([{ text: plain(jobTitle(j)), bold: true }, dimSeg(`  ${run ? `attempt ${run.attempt} · what Claude was given` : "no runs yet"}`)]);
    if (!run) return setDetails([[dimSeg("It hasn't run yet: its prompt is written when it starts.")]]);
    const got = jobPrompt?.runId === run.id ? jobPrompt : null;
    if (!got) return setDetails([[dimSeg("Loading the prompt…")]]);
    if ("error" in got) return setDetails([[{ text: plain(`Prompt unavailable: ${got.error}`), fg: theme.failure }]]);
    const section = (title: string, text: string | null): Seg[][] => [
      [{ text: title, bold: true }],
      ...(text?.trim() ? text.replace(/\s+$/, "").split("\n").map((l) => (l ? [{ text: plain(l) }] : [])) : [[dimSeg("none")]]),
    ];
    setDetails([...section("Prompt", got.got.prompt), [{ text: RULE }], ...section("System prompt", got.got.system)]);
  };

  const lastRun = () => {
    const runs = (workView?.jobs ?? []).filter((j) => !KNOWLEDGE_JOB_TYPES.includes(j.type)).flatMap((j) => j.runs.map((r) => ({ ...r, type: j.type })));
    return runs.sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
  };

  const renderWork = (w: Work) => {
    detailP.name = `WO-${w.number}`;
    if (detailP.tabs !== WORK_TABS_DETAIL) {
      detailP.tabs = WORK_TABS_DETAIL;
      detailP.tab = 0;
    }
    if (detailP.tab === 1 || detailP.tab === 2) {
      header.content = styled([{ text: plain(`WO-${w.number} ${w.title}`), bold: true }, dimSeg(detailP.tab === 1 ? `  ${lastRun() ? `${lastRun()!.type} · attempt ${lastRun()!.attempt}` : "no runs yet"}` : "  plan")]);
      if (detailP.tab === 1) setDetails(logLines.length ? logLines.map((l) => [{ text: plain(l) }]) : [[dimSeg(`No output yet. ${keymap.say("factory.attach")} attaches to the running stage.`)]], { tail: true });
      else setDetails(planText ? planText.split("\n").map((l) => [{ text: plain(l) }]) : [[dimSeg("No plan yet: Planning writes it.")]]);
      return;
    }
    header.content = styled([
      ...pill(w.status[0]!.toUpperCase() + w.status.slice(1), pillColor(WORK_PILL[w.status])),
      { text: " " },
      { text: plain(w.title), bold: true },
      dimSeg(`  ${[`${w.cards.length} card${w.cards.length === 1 ? "" : "s"}`, w.branch, `made ${ago(w.createdAt)}`].filter(Boolean).join(" · ")}`),
    ]);
    const lines: Seg[][] = [[{ text: plain(w.summary) }], []];
    if (w.rationale) lines.push([dimSeg(plain(w.rationale))], []);
    if (w.cardChanged) lines.push([{ text: "A card changed since this work was made.", fg: theme.waiting }], []);
    if (w.waitingReason) lines.push([{ text: plain(w.waitingReason), fg: theme.waiting }], []);
    const retrying = workView?.work.id === w.id ? workView.jobs.find((j) => j.state === "waiting") : undefined;
    if (retrying?.lastError) {
      lines.push(
        [{ text: `${retrying.type} failed (attempt ${retrying.attempts} of ${retrying.maxAttempts}), trying again soon:`, fg: theme.waiting }],
        [dimSeg(plain(retrying.lastError.split("\n")[0]!.slice(0, 200)))],
        [],
      );
    }
    if (w.prUrl) lines.push([dimSeg("PR  "), { text: plain(w.prUrl) }, dimSeg(`  (${keymap.say("factory.open")} opens it)`)], []);
    lines.push([dimSeg("Cards")]);
    for (const wc of w.cards) {
      const c = cardById(wc.cardId);
      lines.push([
        { text: "  " },
        { text: plain(c ? (c.customId ? `${c.customId} ${c.name}` : c.name) : wc.cardId) },
        ...(wc.part ? [dimSeg(`  part: ${plain(wc.part)}`)] : []),
      ]);
    }
    if (w.stages.length) lines.unshift(stageStrip(w.stages), []);
    if (w.status === "pending") lines.push([], [dimSeg(`${keymap.say("factory.go")} starts it: cards to “ai working”, a worktree, Planning → Development → Testing, then a pushed branch and a PR.`)]);
    else if (w.status === "active") lines.push([], [dimSeg(`${keymap.say("factory.attach")} attaches to the running stage (q, esc or ctrl-c come back). ${keymap.say("factory.cancel")} cancels.`)]);
    else if (w.status === "waiting") lines.push([], [dimSeg("r retries the failed step. x cancels.")]);
    setDetails(lines);
  };

  const renderDetail = () => {
    detailP.textRules = null;
    const job = detailOf === "job" ? selectedJob() : null;
    if (job) return renderJob(job);
    const work = detailOf === "work" ? allWorks.find((w) => w.id === works.selected?.id) : undefined;
    if (work) return renderWork(work);
    detailP.name = "Card";
    const card = allCards.find((c) => c.id === cards.selected?.id);
    const fromOther = detailP.tabs === WORK_TABS_DETAIL || detailP.tabs === JOB_TABS_DETAIL || detailP.tabs === CLAUDE_JOB_TABS_DETAIL;
    const got = card ? comments.get(card.id) : undefined;
    const count = got && "list" in got ? got.list.length : 0;
    const tab = fromOther || !card ? 0 : detailP.tab;
    detailP.tabs = card ? ["Overview", count ? `Comments (${count})` : "Comments"] : ["Overview"];
    detailP.tab = tab;
    if (card) ensureComments(card);
    if (card && detailP.tab === 1) return renderComments(card);
    if (!card) {
      header.content = styled([dimSeg(project ? "No card selected." : "No project yet.")]);
      setDetails([project ? [dimSeg(`Cards come from the ClickUp folder in settings (${keymap.say("factory.settings")}). ${keymap.say("factory.sync")} syncs now.`)] : [dimSeg(`Onboarding adds one. ${keymap.say("factory.projects")} opens the project list.`)]]);
      return;
    }
    const step = stepOf(settings, card.status);
    const head: Seg[] = [
      ...pill(card.status, step ? pillColor(STEP_PILL[step]) : theme.gone),
      { text: " " },
      { text: plain(card.name), bold: true },
      dimSeg(`  ${[card.customId, `updated ${ago(card.dateUpdated)}`].filter(Boolean).join(" · ")}`),
    ];
    header.content = styled(head);
    const row = (k: string, v: string): Seg[] => [dimSeg(k.padEnd(12)), { text: plain(v) }];
    // Tags as pills: the needs-info one amber (it waits on someone), the others grey.
    const needsInfo = settings?.triage.needsInfoTag.trim().toLowerCase();
    const tagPills: Seg[] = card.tags.length
      ? card.tags.flatMap((t, i) => [...(i ? [{ text: " " }] : []), ...pill(plain(t), t.toLowerCase() === needsInfo ? theme.waiting : theme.gone)])
      : [dimSeg("none")];
    setDetails([
      row("Status", card.status),
      row("Step", step ?? "none of factory's steps"),
      [dimSeg("Tags".padEnd(12)), ...tagPills],
      row("Code", card.customId ?? "—"),
      row("List", card.listId),
      row("Updated", new Date(card.dateUpdated).toLocaleString()),
      row("Synced", ago(card.syncedAt)),
      row("Link", card.url),
      row("Work", card.workNumber ? `WO-${card.workNumber}` : "none yet"),
      ...(card.triage
        ? [[], [{ text: card.triage === "needs_human" ? "Needs info: " : "Ignored: ", fg: theme.waiting, bold: true }, { text: plain(card.triageNote ?? "") }]]
        : []),
      [],
      [dimSeg(card.triage === "needs_human" ? `Answer on the card in ClickUp; its next change is grouped again. ${keymap.say("factory.open")} opens it.` : `${keymap.say("factory.open")} opens it in the browser.`)],
    ]);
  };

  // Like cards' thread: who wrote it (bold) on the left, when (dim) on the right, the text under it, a rule between
  // two (joined to the border).
  const renderComments = (card: Card) => {
    const got = comments.get(card.id);
    const w = Math.max(20, (details.width || 60) - 2);
    header.content = styled([
      { text: plain(card.customId ? `${card.customId} ${card.name}` : card.name), bold: true },
      dimSeg(got && "list" in got && got.list.length ? `  ${got.list.length} comment${got.list.length === 1 ? "" : "s"} · newest first` : ""),
    ]);
    const placed = new Map<string, { image: NativeImage; columns: number; rows: number }>();
    let rows: Seg[][];
    if (!got) rows = [[dimSeg("Loading comments…")]];
    else if ("error" in got) rows = [[{ text: plain(`Comments unavailable: ${got.error}`), fg: theme.failure }]];
    else if (!got.list.length) rows = [[dimSeg("No comments.")]];
    else {
      rows = [];
      got.list.forEach((c, i) => {
        // The rule between two is drawn by the panel, joined to its border; this row is left blank for it.
        if (i) rows.push([{ text: RULE }]);
        const when = `${new Date(c.date).toLocaleString("en-US", { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })} · ${ago(c.date)}`;
        const name = plain(c.author);
        const gap = Math.max(2, w - Bun.stringWidth(name) - Bun.stringWidth(when));
        rows.push([{ text: name, bold: true, fg: theme.cyan }, { text: " ".repeat(gap) }, dimSeg(when)]);
        const body = c.lines.length ? commentRows(c.lines) : plain(c.text).trim().split("\n").map((l) => (l ? [{ text: l }] : []));
        for (const l of body) rows.push(...(l.length ? wrapSegs(l, w) : [[]]));
        // Its pictures, as cards shows them: the name, then the picture centred, at its own size within the room
        // there is (no taller than the panel less the comment's name line and this one).
        c.images.forEach((m, n) => {
          rows.push([dimSeg("[image] "), { text: plain(m.name) }]);
          if (!m.key) return;
          const got = pictures.get(`${card.id}:${m.key}`);
          if (got === undefined || got === "loading") {
            ensurePicture(card, m.key);
            rows.push([dimSeg("loading…")]);
          } else if ("error" in got) rows.push([dimSeg(plain(`couldn't show it: ${got.error}`))]);
          else {
            const size = fitImage({ pixels: got.image, cell: cellSize(renderer), widest: w, tallest: Math.max(3, (details.height || 20) - 2) });
            const slot = `${c.id}:${n}`;
            placed.set(slot, { image: got.image, ...size });
            for (let r = 0; r < size.rows; r++) rows.push([{ text: `${PICTURE}${slot}` }]);
          }
        });
      });
      rows.push([], [dimSeg("end of thread")]);
    }
    placing = placed;
    setDetails(rows);
    placing = new Map();
  };

  // The detail panel's text, wrapped to rows and scrolled (detailScroll). RULE rows become separators joined to the
  // border. `tail`: a log, shown from its end while it isn't scrolled.
  const setDetails = (lines: Seg[][], o: { tail?: boolean } = {}) => {
    const w = Math.max(10, (details.width || 60) - 2);
    const rows = lines.flatMap((l): Seg[][] => (marker(l) || !l.length ? [l] : wrapSegs(l, w)));
    const height = Math.max(1, details.height || 20);
    detailMax = Math.max(0, rows.length - height);
    // A log scrolled back to its end follows it again.
    if (o.tail && detailScroll !== null && detailScroll >= detailMax) detailScroll = null;
    detailFirst = Math.max(0, Math.min(detailScroll ?? (o.tail ? detailMax : 0), detailMax));
    const shown = rows.slice(detailFirst, detailFirst + height);
    const rules = shown.flatMap((r, n) => (r[0]?.text === RULE ? [n] : []));
    detailP.textRules = rules.length ? { of: details, rows: rules } : null;
    const at = picturesAt(rows, height);
    // A picture's row: its placeholder cells, centred (Kitty); else blank, for OpenTUI to draw over.
    const pictureRow = (n: number): Seg[] => {
      const t = rows[n]![0]!.text;
      if (!kitty || !t.startsWith(PICTURE)) return [];
      const slot = t.slice(PICTURE.length);
      const p = placing.get(slot);
      if (!p) return [];
      const id = kitty.show(p.image, p.columns, p.rows);
      return [{ text: " ".repeat(Math.max(0, Math.floor((w - p.columns) / 2))) }, KittyImages.row(id, n - at.get(slot)!.first, p.columns)];
    };
    details.content = styled(...shown.map((r, n) => (marker(r) ? pictureRow(detailFirst + n) : r)));
    placePictures(at, w);
  };

  // Each picture's rows in the whole text: where its first one is, and which of them are in view (from, to).
  const picturesAt = (rows: Seg[][], height: number) => {
    const at = new Map<string, { first: number; from: number; to: number }>();
    rows.forEach((r, i) => {
      const t = r[0]?.text;
      if (!t?.startsWith(PICTURE)) return;
      const id = t.slice(PICTURE.length);
      const a = at.get(id) ?? { first: i, from: -1, to: -1 };
      if (i >= detailFirst && i < detailFirst + height) {
        if (a.from < 0) a.from = i - a.first;
        a.to = i - a.first + 1;
      }
      at.set(id, a);
    });
    return at;
  };

  // Without Kitty: the pictures whose rows are in view, drawn by OpenTUI over those rows, centred, cut to the rows
  // shown when one is scrolled partly out. Positions are in the detail box, inside its border.
  const placePictures = (at: Map<string, { first: number; from: number; to: number }>, w: number) => {
    if (kitty) return;
    const box = detailP.node;
    const top0 = details.y - box.y - 1;
    const left0 = details.x - box.x - 1 + 1;
    const list: ImageSlot[] = [];
    for (const [id, a] of at) {
      const p = placing.get(id);
      if (!p || a.from < 0) continue;
      list.push({
        id,
        image: p.image,
        left: left0 + Math.max(0, Math.floor((w - p.columns) / 2)),
        top: top0 + a.first + a.from - detailFirst,
        width: p.columns,
        rows: p.rows,
        from: a.from,
        to: a.to,
      });
    }
    slots.place(list);
  };

  // Downloads a comment's picture (through the daemon) and decodes it.
  const ensurePicture = (card: Card, key: string) => {
    const id = `${card.id}:${key}`;
    if (!project || pictures.has(id)) return;
    pictures.set(id, "loading");
    const projectId = project.id;
    void (async () => {
      try {
        const bytes = await client.bytes(`/projects/${projectId}/cards/${card.id}/images/${encodeURIComponent(key)}`);
        pictures.set(id, { image: decodeImage(bytes) });
      } catch (err) {
        pictures.set(id, { error: errText(err) });
      }
      // The oldest go, but never the open card's (they may be on screen).
      for (const [k, v] of pictures) {
        if (pictures.size <= PICTURES_KEPT) break;
        if (k.startsWith(`${cards.selected?.id}:`) || v === "loading") continue;
        if (typeof v === "object" && "image" in v) {
          kitty?.forget(v.image);
          v.image.dispose();
        }
        pictures.delete(k);
      }
      if (detailOf === "card" && cards.selected?.id === card.id) renderDetail();
    })();
  };

  const scrollDetail = (by: number) => {
    detailScroll = Math.max(0, Math.min(detailFirst + by, detailMax));
    renderDetail();
  };

  // Reads the card's comments unless they're known for it as it is now; `force` reads them again.
  const ensureComments = (card: Card, force = false) => {
    const got = comments.get(card.id);
    if (!project || loadingComments.has(card.id) || (!force && got && got.at === card.dateUpdated)) return;
    if (commentTimer) clearTimeout(commentTimer);
    const projectId = project.id;
    // A moment after the cursor stops, so j-j-j doesn't read every card on the way.
    commentTimer = setTimeout(async () => {
      loadingComments.add(card.id);
      try {
        const list = await client.get<CardComment[]>(`/projects/${projectId}/cards/${card.id}/comments`);
        comments.set(card.id, { at: card.dateUpdated, list });
      } catch (err) {
        comments.set(card.id, { at: card.dateUpdated, error: errText(err) });
      }
      loadingComments.delete(card.id);
      if (detailOf === "card" && cards.selected?.id === card.id) renderDetail();
    }, force ? 0 : 250);
  };

  const renderProject = () => {
    if (!project) {
      projectLine.content = styled([dimSeg("No project yet")]);
      return;
    }
    const folder = settings?.clickup.folderName;
    projectLine.content = styled([{ text: plain(project.name), bold: true }, ...(folder ? [dimSeg(" → "), { text: plain(folder) }] : []), dimSeg(`  ${plain(tildify(project.repoPath, homedir()))}`)]);
  };

  const H = (id: ActionId) => keymap.hint(id);
  const renderBar = () => {
    const k: [string, string][] =
      focus === "detail"
        ? [[H("factory.left"), "back"], ...(detailOf === "card" && detailP.tab === 1 ? [[keymap.pair("move.down", "move.up"), "scroll"] as [string, string]] : []), [keymap.pair("factory.tab-prev", "factory.tab-next"), "tab"], [H("factory.open"), "open"]]
        : focus === "project"
          ? [["enter", "switch project"]]
          : [[keymap.pair("move.down", "move.up"), "move"], [keymap.pair("factory.tab-prev", "factory.tab-next"), "tab"], ...(detailP.tabs.length > 1 ? [[keymap.pair("factory.detail-tab-prev", "factory.detail-tab-next"), "detail tab"] as [string, string]] : []), [keymap.pair("factory.detail-down", "factory.detail-up"), "scroll detail"], ["enter", "details"], [H("factory.open"), "open"]];
    if (detailOf === "job") {
      const j = selectedJob();
      if (j?.runs.some((r) => r.tmuxSession)) k.push([H("factory.attach"), "attach"]);
      if (j?.state === "failed") k.push([H("factory.retry"), "retry"]);
    }
    if (detailOf === "work" && works.selected) {
      const w = allWorks.find((x) => x.id === works.selected!.id);
      if (w?.status === "pending") k.push([H("factory.go"), "go"]);
      if (w?.status === "active") k.push([H("factory.attach"), "attach"]);
      if (w?.status === "waiting") k.push([H("factory.retry"), "retry"], [H("factory.replan"), "plan again"]);
      if (w && w.status !== "delivered" && w.status !== "cancelled") k.push([H("factory.cancel"), "cancel"]);
    }
    k.push([H("factory.sync"), "sync"], [H("factory.regroup"), "regroup"], [H("factory.settings"), "settings"], [H("factory.projects"), "projects"], [H("app.screens"), "screens"], [H("app.quit"), "quit"]);
    const state: string[] = [];
    if (project) state.push(project.name);
    if (syncing) state.push("syncing…");
    else if (sync?.lastFinishedAt) state.push(`synced ${ago(sync.lastFinishedAt)}`);
    const g = grouping();
    if (g?.state === "leased" || g?.state === "queued") state.push("grouping cards…");
    else if (g?.state === "waiting") state.push("grouping: retry soon");
    if (note) state.push(note);
    const error = !connected
      ? `daemon not connected (${client.url}): ${config.alias} start`
      : sync?.lastError
        ? `sync failed: ${sync.lastError}`
        : g?.state === "failed"
          ? `grouping failed: ${(g.lastError ?? "").split("\n")[0]} (${keymap.say("factory.regroup")} tries again)`
          : undefined;
    bar.set({ error: error ? plain(error) : undefined, keys: keys([H("app.search"), "search"], [H("app.help"), "keys"], ...k), state });
  };

  const setFocus = (f: Focus) => {
    focus = f;
    if (f !== "detail") lastLeft = f;
    projectP.focused = f === "project";
    jobsP.focused = f === "jobs";
    jobList.focused = f === "jobs";
    worksP.focused = f === "works";
    cardsP.focused = f === "cards";
    detailP.focused = f === "detail";
    works.focused = f === "works";
    cards.focused = f === "cards";
    // Jobs grows when focused (all recent jobs); otherwise it's only as tall as what's running.
    if (f === "jobs") {
      jobsP.node.height = "auto";
      jobsP.node.flexGrow = 3;
      jobsP.node.flexShrink = 1;
    } else if (f !== "detail") {
      jobsP.node.flexGrow = 0;
      jobsP.node.flexShrink = 0;
    }
    if (f !== "detail") renderJobs();
    worksP.node.flexGrow = f === "works" ? 3 : 1;
    cardsP.node.flexGrow = f === "cards" ? 3 : 1;
    if (f === "works" || f === "cards" || f === "jobs") {
      const of = f === "works" ? "work" : f === "jobs" ? "job" : "card";
      if (of !== detailOf) detailScroll = null;
      detailOf = of;
      renderDetail();
      if (f === "jobs") void loadJobLog();
    }
    renderBar();
  };

  // ---------- data ----------
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  const reload = async () => {
    renderProject();
    if (!project) {
      renderJobs();
      renderWorks();
      return renderCards();
    }
    try {
      const id = project.id;
      [settings, allCards, sync, allWorks, jobs] = await Promise.all([
        client.get<Settings>(`/projects/${id}/settings`),
        client.get<Card[]>(`/projects/${id}/cards`),
        client.get<SyncState>(`/projects/${id}/sync`),
        client.get<Work[]>(`/projects/${id}/works`),
        client.get<JobView[]>(`/projects/${id}/jobs?limit=50`),
      ]);
      connected = true;
    } catch (err) {
      note = errText(err);
    }
    renderProject();
    renderJobs();
    renderWorks();
    renderCards();
    renderBar();
    void loadWork();
    void loadJobLog();
  };
  const reloadSoon = () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void reload(), 250);
  };

  // The project's lists are in, for what a search opens.
  const loaded = Promise.withResolvers<void>();
  const useProject = async (p: Project | null) => {
    project = p;
    session.projectId = p?.id ?? null;
    settings = null;
    allCards = [];
    allWorks = [];
    jobs = [];
    sync = null;
    await reload();
    if (p) loaded.resolve();
  };

  const syncNow = async () => {
    if (!project || syncing) return;
    syncing = true;
    note = "";
    renderBar();
    try {
      const r = await client.post<SyncResult>(`/projects/${project.id}/sync`, undefined, 120_000);
      note = r.changed ? `${r.changed} changed` : "no changes";
    } catch (err) {
      note = "";
      if (sync) sync.lastError = errText(err);
    }
    syncing = false;
    await reload();
  };

  const addProject = async () => {
    const created = await modals.run(() => onboard(modals, client, { cwd, existing: projects }));
    if (!created) return false;
    projects = await client.get<Project[]>("/projects");
    await useProject(projects.find((p) => p.id === created.id) ?? created);
    return true;
  };

  const pickProject = async () => {
    if (modals.open) return;
    const picked = await modals.pick<Project | "new">("Projects", [
      ...projects.map((p) => ({ label: p.name, hint: p.repoPath, value: p as Project | "new", current: p.id === project?.id })),
      { label: "Add a project…", value: "new" as const },
    ]);
    if (picked === "new") await addProject();
    else if (picked) await useProject(picked);
  };

  // The selected work's details, and its Log or Plan when that tab is open.
  const loadWork = async () => {
    const id = detailOf === "work" ? works.selected?.id : undefined;
    if (!id) {
      workView = null;
      return;
    }
    try {
      workView = await client.get<WorkView>(`/works/${id}`);
      const run = lastRun();
      if (detailP.tab === 1 && run) logLines = (await client.get<{ lines: string[] }>(`/runs/${run.id}/log?lines=400`)).lines;
      else if (detailP.tab === 1) logLines = [];
      if (detailP.tab === 2) {
        planText = await client
          .get<Artifact>(`/works/${id}/artifacts/plan`)
          .then((a) => a.content ?? "")
          .catch(() => "");
      }
    } catch (err) {
      note = errText(err);
    }
    renderDetail();
    renderBar();
  };

  // The selected job's last run, as its Log tab shows it.
  const loadJobLog = async () => {
    if (detailOf === "job" && detailP.tab === 2) return loadJobPrompt();
    const j = detailOf === "job" && detailP.tab === 1 ? selectedJob() : null;
    const run = j ? lastRunOf(j) : null;
    if (!run?.tmuxSession) {
      jobLog = [];
      if (detailOf === "job") renderDetail();
      return;
    }
    try {
      jobLog = (await client.get<{ lines: string[] }>(`/runs/${run.id}/log?lines=400`)).lines;
    } catch (err) {
      note = errText(err);
    }
    renderDetail();
  };

  // The selected job's last run's prompt (once per run).
  const loadJobPrompt = async () => {
    const j = selectedJob();
    const run = j ? lastRunOf(j) : null;
    if (!run || jobPrompt?.runId === run.id) return renderDetail();
    try {
      jobPrompt = { runId: run.id, got: await client.get<RunPrompt>(`/runs/${run.id}/prompt`) };
    } catch (err) {
      jobPrompt = { runId: run.id, error: errText(err) };
    }
    if (detailOf === "job" && selectedJob()?.id === j!.id) renderDetail();
  };

  // Its tmux session: while it runs, and for a while after (the daemon closes it 10 minutes after the run ends).
  const attachJob = async () => {
    const j = selectedJob();
    if (!j || modals.open) return;
    const run = [...j.runs].filter((r) => r.tmuxSession).sort((a, b) => b.startedAt - a.startedAt)[0];
    const tmux = Bun.which("tmux");
    if (!run?.tmuxSession) {
      note = "this job has no Claude session";
      return renderBar();
    }
    if (!tmux) {
      note = "tmux isn't on PATH";
      return renderBar();
    }
    if (!listSessions(tmux).includes(run.tmuxSession)) {
      note = "its session is closed; the Log tab has its output";
      return renderBar();
    }
    await renderer.suspend();
    Bun.spawnSync(attachArgv(tmux, run.tmuxSession), { stdio: ["inherit", "inherit", "inherit"] });
    await renderer.resume();
    askFullKeys(renderer);
    void loadJobLog();
  };

  // A run that wasn't allowed to run some commands stops the same way again: asks which to allow from now on. False: you
  // backed out, so nothing is retried.
  const allowRefused = async (jobId: string, projectId: string): Promise<boolean> => {
    const choices = await client.get<AllowChoice[]>(`/jobs/${jobId}/refused`);
    if (!choices.length) return true;
    const picked = await modals.pickMany("Allow these commands?", choices.map((c) => ({ label: c.label, value: c })), {
      note: [[{ text: "The last run wasn't allowed to run these. Choose what agents may run in this project" }], [{ text: "from now on, or none to retry as it is." }]],
    });
    if (!picked) return false;
    if (!picked.length) return true;
    const rules = picked.flatMap((c) => c.rules);
    const sure = await modals.confirm(
      "Allow, and retry?",
      [
        ...rules.map((r): Seg[] => [{ text: plain(r), bold: true }]),
        [],
        [{ text: "Added to this project's Extra Bash rules, for Development and Testing.", fg: theme.waiting }],
        [{ text: "Package installs can run the packages' own scripts.", fg: theme.waiting }],
      ],
      "Allow and retry",
      "Not now",
      { safe: true },
    );
    if (!sure) return false;
    const now = await client.get<Settings>(`/projects/${projectId}/settings`);
    await client.patch(`/projects/${projectId}/settings`, { agent: { allowBash: [...new Set([...now.agent.allowBash, ...rules])] } });
    return true;
  };

  const retryJob = async () => {
    const j = selectedJob();
    if (!j || j.state !== "failed" || modals.open) return;
    try {
      if (!(await modals.run(() => allowRefused(j.id, j.projectId)))) return;
      await client.post(`/jobs/${j.id}/retry`);
      note = `${jobName(j.type)} retrying`;
    } catch (err) {
      note = errText(err);
    }
    renderBar();
  };

  const selectedWork = () => allWorks.find((w) => w.id === works.selected?.id) ?? null;

  const workAction = async (action: "go" | "cancel" | "retry") => {
    const w = selectedWork();
    if (!w || modals.open) return;
    if (action === "go") {
      const one = w.cards.length === 1;
      const status = (step: keyof Settings["statuses"]) => settings?.statuses[step] || step;
      const ok = await modals.confirm(`Go on WO-${w.number}?`, [
        [{ text: plain(w.title), bold: true }],
        [],
        [{ text: `${one ? "Its card moves" : `Its ${w.cards.length} cards move`} to “${status("ai working")}” in ClickUp, a worktree` }],
        [{ text: "is made, then Claude plans, builds and tests the change." }],
        [],
        [{ text: "When the tests pass, factory pushes the branch and opens a PR,", fg: theme.waiting }],
        [{ text: `comments its link on the card${one ? "" : "s"} and moves ${one ? "it" : "them"} to “${status("ready for human")}”.`, fg: theme.waiting }],
      ], "Go", "Not now");
      if (!ok) return;
    }
    if (action === "cancel") {
      const ok = await modals.confirm(`Cancel WO-${w.number}?`, [
        [{ text: "Its running stage stops. The cards stay where they are in ClickUp, and the branch and worktree stay." }],
      ], "Cancel the work", "Keep it");
      if (!ok) return;
    }
    try {
      if (action === "retry") {
        const { jobs } = await client.get<{ jobs: Job[] }>(`/works/${w.id}`);
        const failed = jobs.filter((j) => j.state === "failed" && !KNOWLEDGE_JOB_TYPES.includes(j.type)).at(-1);
        if (failed && !(await modals.run(() => allowRefused(failed.id, w.projectId)))) return;
      }
      await client.post(`/works/${w.id}/${action}`);
      followWork = w.id;
      note = action === "go" ? `WO-${w.number} started` : action === "cancel" ? `WO-${w.number} cancelled` : `WO-${w.number} retrying`;
    } catch (err) {
      note = errText(err);
    }
    renderBar();
  };

  const replan = async () => {
    const w = selectedWork();
    if (!w || w.status !== "waiting" || modals.open) return;
    const text = await modals.text(`Plan WO-${w.number} again`, {
      note: [[{ text: "Claude gets the old plan and why it got stuck, then every stage" }], [{ text: "runs again in the same worktree. Anything it should know?" }]],
      placeholder: "optional: what to do differently",
    });
    if (text === null) return;
    try {
      await client.post(`/works/${w.id}/replan`, { note: text });
      followWork = w.id;
      note = `WO-${w.number} is being planned again`;
    } catch (err) {
      note = errText(err);
    }
    renderBar();
  };

  // Hands the terminal to the stage's tmux session; q, esc or ctrl-c come back.
  const attach = async () => {
    const w = selectedWork();
    if (!w || modals.open) return;
    await loadWork();
    const run = lastRun();
    const tmux = Bun.which("tmux");
    if (!run?.tmuxSession || run.outcome !== "running") {
      note = "nothing is running for this work";
      return renderBar();
    }
    if (!tmux) {
      note = "tmux isn't on PATH";
      return renderBar();
    }
    await renderer.suspend();
    Bun.spawnSync(attachArgv(tmux, run.tmuxSession), { stdio: ["inherit", "inherit", "inherit"] });
    await renderer.resume();
    askFullKeys(renderer);
    void loadWork();
  };

  const regroup = async () => {
    if (!project) return;
    try {
      await client.post(`/projects/${project.id}/regroup`);
      note = "regrouping";
    } catch (err) {
      note = errText(err);
    }
    renderBar();
  };

  // Goes to what a search found: its panel, on a tab that has it.
  const open = async (t: Target) => {
    await loaded.promise;
    const known = () => (t.kind === "card" ? allCards : t.kind === "work" ? allWorks : jobs).some((x) => x.id === t.id);
    if (!known()) await reload();
    if (!known()) {
      note = `that ${t.kind} is gone`;
      return renderBar();
    }
    if (t.kind === "card") {
      if (!shownCards().some((c) => c.id === t.id)) cardsP.setTab(2);
      renderCards();
      setFocus("cards");
      cards.select(t.id);
    } else if (t.kind === "work") {
      followWork = null;
      const status = allWorks.find((w) => w.id === t.id)!.status;
      worksP.setTab(WORK_TABS.findIndex((x) => x.statuses.includes(status)));
      renderWorks();
      setFocus("works");
      works.select(t.id);
      void loadWork();
    } else {
      jobsP.setTab(ongoing(jobs.find((j) => j.id === t.id)!) ? 0 : 1);
      renderJobs();
      setFocus("jobs");
      jobList.select(t.id);
    }
  };

  const openSettings = () => {
    if (project && !modals.open) void modals.run(() => editSettings(modals, client, project!, { alias: config.alias })).then(reload);
  };

  // The same as the keys do.
  const run: Screen["run"] = async (c) => {
    if (c.name === "add-project") return modals.open ? undefined : void addProject();
    await loaded.promise;
    if (c.name === "sync") void syncNow();
    else if (c.name === "regroup") void regroup();
    else if (c.name === "settings") openSettings();
    else if (c.work) {
      await open({ kind: "work", id: c.work });
      if (works.selected?.id !== c.work) return;
      if (c.name === "attach") void attach();
      else if (c.name === "replan") void replan();
      else if (c.name === "go" || c.name === "cancel" || c.name === "retry") void workAction(c.name);
    }
  };

  const openCard = () => {
    // From a work, its PR once there is one, else its first card.
    const w = detailOf === "work" ? allWorks.find((x) => x.id === works.selected?.id) : undefined;
    const id = w ? w.cards[0]?.cardId : cards.selected?.id;
    const url = w?.prUrl ?? (id ? cardById(id)?.url : undefined);
    if (!url) return;
    try {
      Bun.spawn(["open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    } catch (err) {
      note = errText(err);
      renderBar();
    }
  };

  // The detail panel's next or previous tab, for what it shows.
  const detailTab = (dir: 1 | -1) => {
    if (detailP.tabs.length < 2) return;
    detailP.setTab(detailP.tab + dir);
    detailScroll = null;
    if (detailOf === "card") {
      const card = cards.selected ? cardById(cards.selected.id) : undefined;
      if (card && detailP.tab === 1) ensureComments(card, true);
    }
    renderDetail();
    renderBar();
    if (detailOf === "work") void loadWork();
    if (detailOf === "job") void loadJobLog();
  };

  // ---------- keys ----------
  // Moving: the comments scroll in the card's Comments tab, else the focused list moves
  // (the cards list when the detail is focused).
  const moveBy = (d: number) => {
    if (focus === "project") return;
    if (focus === "detail" && detailOf === "card" && detailP.tab === 1) return scrollDetail(d);
    if (focus === "works") followWork = null;
    (focus === "works" ? works : focus === "jobs" ? jobList : cards).move(d);
  };
  // A panel's next or previous tab.
  const panelTab = (d: 1 | -1) => {
    if (focus === "cards") {
      cardsP.setTab(cardsP.tab + d);
      renderCards();
    } else if (focus === "works") {
      followWork = null;
      worksP.setTab(worksP.tab + d);
      renderWorks();
      renderDetail();
    } else if (focus === "jobs") {
      jobsP.setTab(jobsP.tab + d);
      renderJobs();
      renderDetail();
    } else if (focus === "detail") detailTab(d);
  };
  const act = (id: ActionId) => {
    const rows = rowsOf(id);
    if (rows !== null) return moveBy(rows);
    switch (id) {
      case "factory.project":
        return setFocus("project");
      case "factory.jobs":
        return setFocus("jobs");
      case "factory.works":
        return setFocus("works");
      case "factory.cards":
        return setFocus("cards");
      case "factory.detail":
        return setFocus("detail");
      case "factory.left":
        return setFocus(lastLeft);
      case "factory.tab-prev":
        return panelTab(-1);
      case "factory.tab-next":
        return panelTab(1);
      // The detail's tabs and text from wherever you are (the left panels have tabs of their own).
      case "factory.detail-tab-prev":
        return detailTab(-1);
      case "factory.detail-tab-next":
        return detailTab(1);
      case "factory.detail-down":
        return scrollDetail(1);
      case "factory.detail-up":
        return scrollDetail(-1);
      case "factory.go":
        if (detailOf === "work") void workAction("go");
        return;
      case "factory.cancel":
        if (detailOf === "work") void workAction("cancel");
        return;
      case "factory.retry":
        if (detailOf === "work") void workAction("retry");
        else if (detailOf === "job") void retryJob();
        return;
      case "factory.replan":
        if (detailOf === "work") void replan();
        return;
      case "factory.attach":
        if (detailOf === "work") void attach();
        else if (detailOf === "job") void attachJob();
        return;
      case "factory.regroup":
        return void regroup();
      case "factory.sync":
        return void syncNow();
      case "factory.open":
        return openCard();
      case "factory.settings":
        return openSettings();
      case "factory.projects":
        return void pickProject();
    }
  };
  // The keys that are no action's: a popup's, tab and enter.
  const onKey = (key: KeyEvent) => {
    if (modals.key(key)) return;
    if (key.name === "tab") setFocus(focus === "detail" ? lastLeft : "detail");
    else if (key.name === "return" || key.name === "enter") {
      if (focus === "project") void pickProject();
      else if ((focus === "cards" && cards.selected) || (focus === "works" && works.selected) || (focus === "jobs" && jobList.selected)) setFocus("detail");
    }
  };
  cards.onMove = () => {
    if (focus === "cards") detailOf = "card";
    detailScroll = null;
    renderDetail();
  };
  jobList.onMove = () => {
    if (focus === "jobs") detailOf = "job";
    detailScroll = null;
    jobLog = [];
    renderDetail();
    renderBar();
    void loadJobLog();
  };
  works.onMove = () => {
    if (focus === "works") detailOf = "work";
    detailScroll = null;
    logLines = [];
    planText = "";
    renderDetail();
    void loadWork();
  };

  // ---------- start ----------
  client.follow({
    signal: follow.signal,
    onEvent: (e: FactoryEvent) => {
      if ((RELOAD_ON.has(e.kind) || e.kind.startsWith("work.")) && (!project || e.projectId === project.id)) reloadSoon();
    },
    onConnection: (up) => {
      if (up === connected) return;
      connected = up;
      renderBar();
      if (up) reloadSoon();
    },
  });
  // The keys in titles, texts and the bar, as they are now.
  const renderKeys = () => {
    projectP.key = H("factory.project") || undefined;
    jobsP.key = H("factory.jobs") || undefined;
    worksP.key = H("factory.works") || undefined;
    cardsP.key = H("factory.cards") || undefined;
    detailP.key = H("factory.detail") || undefined;
    renderWorks();
    renderCards();
    renderBar();
  };
  const offKeys = keymap.onChange(renderKeys);
  const barTimer = setInterval(renderBar, 10_000);
  // An open Log tab follows the run.
  const logTimer = setInterval(() => {
    if (!parent.visible) return;
    if (detailOf === "work" && detailP.tab === 1 && !modals.open) void loadWork();
    if (detailOf === "job" && detailP.tab === 1 && !modals.open) void loadJobLog();
  }, 2_000);
  setFocus("cards");
  renderKeys();

  void (async () => {
    try {
      projects = await client.get<Project[]>("/projects");
    } catch (err) {
      connected = false;
      note = errText(err);
      renderBar();
      return;
    }
    if (projects.length) return useProject(projects.find((p) => p.id === session.projectId) ?? projects[0]!);
    // First run: onboarding, on top of the (empty) screen.
    if (!(await addProject())) quit();
  })();

  return {
    mode: "factory",
    fixed: [
      { keys: ["enter"], name: "Open, or switch project" },
      { keys: ["tab"], name: "Into the detail panel and back" },
    ],
    act,
    key: onKey,
    paste: (text) => void modals.paste(text),
    busy: () => modals.open,
    open,
    run,
    // The project may have been switched in another screen.
    shown: () => {
      const p = projects.find((x) => x.id === session.projectId);
      if (p && p.id !== project?.id) void useProject(p);
    },
    unmount: () => {
      follow.abort();
      offKeys();
      kitty?.dispose();
      clearInterval(barTimer);
      clearInterval(logTimer);
      if (reloadTimer) clearTimeout(reloadTimer);
      if (commentTimer) clearTimeout(commentTimer);
      jobList.destroy();
      works.destroy();
      cards.destroy();
    },
  };
}
