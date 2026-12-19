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
import { attachArgv, listSessions, TEXT_MARK } from "@factory/agent";
import {
  type Artifact,
  attachmentKey,
  blockersOf,
  type Card,
  type CardComment,
  type CardDetail,
  type CommentLine,
  type FactoryEvent,
  type AllowChoice,
  type Job,
  type Project,
  AGENT_JOB_TYPES,
  KNOWLEDGE_JOB_TYPES,
  type Run,
  type RunLearned,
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
  contOf,
  cut,
  decodeImage,
  dimSeg,
  fitImage,
  type ActionId,
  keymap,
  Keys,
  queryWords,
  rowsOf,
  askFullKeys,
  allowPassthrough,
  type ImageSlot,
  ImageSlots,
  KittyImages,
  kittyTerminal,
  sessionWriter,
  keys,
  markdownRows,
  ansiSegs,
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
  ticker,
  timeCell,
  width as segsWidth,
  wrapSegs,
} from "@factory/tui-kit";
import { BoxRenderable, type KeyEvent, type NativeImage, type RGBA, TextRenderable } from "@opentui/core";
import { homedir } from "node:os";
import { jobColor, jobMoney, workMoney } from "./costs.ts";
import { jobName, jobTitle as jobTitleOf, ongoing, sessionLabel } from "./jobs.ts";
import { onboard } from "./onboarding.ts";
import { type Phase, phasesOf, runTime, runTimes, timesByType } from "./phases.ts";
import { editSettings } from "./settings-page.ts";
import type { Screen, ScreenContext, Target } from "./shell.ts";

type Focus = "project" | "jobs" | "works" | "cards" | "detail";
type Section = "jobs" | "works" | "cards";
const sectionOf = (f: Focus): Section | null => (f === "jobs" || f === "works" || f === "cards" ? f : null);
// What a work's or job's References row goes to: a card, work or job in its panel, or a PR in the browser.
type Ref = { kind: "card" | "work" | "job"; id: string } | { kind: "pr"; url: string };
// A References row: what it is (dim), its title, a dim label and a mark, like a list's row.
type RefItem = { ref: Ref; kind: string; title: string; label?: string; mark?: Row["mark"]; /** Before the title (dim then). */ pill?: { label: string; color: RGBA } };
// A run with what its end reported (grouping's counts, a stage's commit…).
type RunView = Run & { summary?: Record<string, unknown> };
type JobView = Job & { runs: RunView[] };
type WorkView = { work: Work; jobs: JobView[]; artifacts: (Omit<Artifact, "content"> & { size: number })[] };
const WORK_TABS_DETAIL = ["Overview", "Phases", "Plan"];
// The Phases tab's sidebar: its width, the rule on its right included.
const PHASES_W = 22;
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
// `times`: how long each stage's runs took, its retries added (timesByType); without them, the stage's own last start
// to end.
function stageStrip(stages: Stage[], times?: Record<string, number>): Seg[] {
  const out: Seg[] = [];
  stages.forEach((s, i) => {
    if (i > 0) out.push(dimSeg(" ─ "));
    const name = s.name[0]!.toUpperCase() + s.name.slice(1);
    const ms = times?.[s.name] ?? (s.startedAt ? (s.finishedAt ?? Date.now()) - s.startedAt : null);
    const took = s.startedAt && ms !== null ? runTime(ms) : "";
    if (s.state === "passed") out.push({ text: "✓ ", fg: theme.focus, bold: true }, { text: name }, dimSeg(took ? ` ${took}` : ""));
    else if (s.state === "running") out.push(markSeg("running", Math.floor(Date.now() / 150)), { text: ` ${name}`, bold: true }, dimSeg(` ${took}`));
    else if (s.state === "failed") out.push({ text: "✗ ", fg: theme.failure, bold: true }, { text: name, fg: theme.failure }, dimSeg(took ? ` ${took}` : ""));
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

export function mountScreen({ renderer, client, config, parent, session, cwd, quit, moved: onMoved, travel }: ScreenContext): Screen {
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
  // A work's Phases tab: its phases in a sidebar on the left of the log (shown only there).
  const detailRow = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1, minHeight: 0 });
  // Its last column is the line the panel draws (Panel.divider), joined to the rule above and the bottom border.
  const phaseSide = new BoxRenderable(renderer, { width: PHASES_W, flexShrink: 0, paddingRight: 1, visible: false });
  const phaseList = new TextRenderable(renderer, { content: "", flexGrow: 1, wrapMode: "none" });
  phaseSide.add(phaseList);
  detailRow.add(phaseSide);
  detailRow.add(details);
  detailP.add(header);
  detailP.add(detailP.rule());
  detailP.add(detailRow);
  detailP.divider = { of: phaseSide, mark: null };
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
  // The selected work's jobs and artifacts, and what its Phases and Plan tabs show.
  let workView: WorkView | null = null;
  // The Phases tab: the run selected (j/k in the detail), whether it follows the newest one (until you move), and
  // the log shown, by run.
  let phaseAt: string | null = null;
  let phaseFollow = true;
  // The log has the focus (enter or l from the sidebar; h or esc go back): j/k, ctrl+d/u and gg/G scroll it.
  let logFocus = false;
  let logLines: string[] = [];
  let logOf: string | null = null;
  let planText = "";
  // A work just acted on (go, cancel, retry): the list follows it to its new tab until you move yourself.
  let followWork: string | null = null;
  let sync: SyncState | null = null;
  let connected = true;
  let syncing = false;
  let note = "";
  let focus: Focus = "cards";
  let lastLeft: Exclude<Focus, "detail"> = "cards";
  // Each list's `/` filter (null: none), kept while you're in other panels, and the list it's being typed in.
  const filters: Record<Section, string | null> = { jobs: null, works: null, cards: null };
  let typing: Section | null = null;
  // The selected job's Log tab.
  let jobLog: string[] = [];
  // The selected job's last run's prompt (its Prompt tab), by run: it doesn't change.
  let jobPrompt: { runId: string; got: RunPrompt } | { runId: string; error: string } | null = null;
  // What a learn run changed and confirmed, by run; asked again after a while, since you may approve a proposal.
  const learned = new Map<string, { at: number; got: RunLearned } | { at: number; error: string }>();
  const learning = new Set<string>();
  // Cards' comments and details (description, fields, subtasks), read when a card is selected (like cards: browsing a
  // card gets its count), kept per card until it changes (its dateUpdated) or the Comments tab is opened again.
  const comments = new Map<string, { at: number; list: CardComment[] } | { at: number; error: string }>();
  const cardDetails = new Map<string, { at: number; got: CardDetail } | { at: number; error: string }>();
  const loadingCards = new Set<string>();
  let cardTimer: ReturnType<typeof setTimeout> | null = null;
  // The selected work's or job's References (Overview): the rows, which one the cursor is on (j/k in the detail), and
  // whose they are (the cursor goes back to the first for another). `revealRef`: scroll it into view on the next draw.
  let refs: Ref[] = [];
  let refAt = 0;
  let refsOf = "";
  let revealRef = false;
  const refLines = new WeakMap<Seg[], number>();
  // Comments' pictures, by `${card}:${key}`: decoded, or why not (downloaded through the daemon).
  const pictures = new Map<string, { image: NativeImage } | { error: string } | "loading">();
  // The pictures the comments being drawn place (slot id → image and size), for setDetails.
  let placing = new Map<string, { image: NativeImage; columns: number; rows: number }>();
  // Where the detail panel's text is scrolled to (J/K, or j/k in it): its first row, or null for where it starts by
  // itself (the top; the end for a log, which follows new output).
  let detailScroll: number | null = null;
  // Back and forward (history.ts): while `holding`, the moves a jump makes on its way are one step, told after it.
  let holding = 0;
  const moved = (jump = false) => {
    if (!holding) onMoved?.(jump);
  };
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
  // What a section's filter keeps: those with every word in `text`, in any order and any case.
  const kept = <T,>(s: Section, list: T[], text: (x: T) => string): T[] => {
    const words = queryWords(filters[s] ?? "");
    if (!words.length) return list;
    return list.filter((x) => {
      const t = text(x).toLowerCase();
      return words.every((w) => t.includes(w));
    });
  };
  // The filter after the panel's name (`Jobs /test`), its words marked in the rows.
  const showFilter = (s: Section, p: Panel, l: RowList) => {
    const f = filters[s];
    p.filter = f === null ? null : { text: plain(f), typing: typing === s };
    l.highlight = queryWords(f ?? "");
  };
  const unmatched = (s: Section) => `Nothing matches /${plain(filters[s] ?? "")}.`;

  const renderCards = () => {
    showFilter("cards", cardsP, cards);
    const all = shownCards().sort((a, b) => b.dateUpdated - a.dateUpdated);
    const list = kept("cards", all, (c) => `${c.customId ?? ""} ${c.name} ${c.status} ${c.workNumber ? `WO-${c.workNumber}` : ""}`);
    cards.empty = all.length && !list.length
      ? unmatched("cards")
      : !project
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
    cardsP.footer = list.length < all.length ? `${list.length} of ${all.length}` : list.length ? `${list.length} card${list.length === 1 ? "" : "s"}` : "";
    renderDetail();
  };

  const renderWorks = () => {
    const followed = followWork ? allWorks.find((w) => w.id === followWork) : undefined;
    if (followed) {
      const at = WORK_TABS.findIndex((t) => t.statuses.includes(followed.status));
      if (at >= 0 && at !== worksP.tab) worksP.setTab(at);
    }
    showFilter("works", worksP, works);
    const tab = WORK_TABS[worksP.tab]!;
    const inTab = allWorks.filter((w) => tab.statuses.includes(w.status));
    // Pending: what to do first on top (grouping numbers works in that order). The other tabs: newest first.
    if (worksP.tab === 0) inTab.sort((a, b) => a.number - b.number);
    const list = kept("works", inTab, (w) => `WO-${w.number} ${w.title} ${w.status}`);
    const g = grouping();
    works.empty = inTab.length && !list.length
      ? unmatched("works")
      : !project
      ? "No project yet."
      : g && (g.state === "leased" || g.state === "queued")
        ? "Grouping ready-for-ai cards into works…"
        : worksP.tab === 0
          ? settings && !settings.triage.autoGroup
            ? `No pending works. Automatic grouping is off (${keymap.say("factory.auto-group")}); ${keymap.say("factory.regroup")} groups the cards.`
            : `No pending works. Ready-for-ai cards are grouped after each sync; ${keymap.say("factory.regroup")} regroups.`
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
    worksP.footer = list.length < inTab.length ? `${list.length} of ${inTab.length}` : list.length ? `${list.length} of ${allWorks.length}` : "";
    if (followed) {
      detailOf = "work";
      works.select(followed.id);
    }
  };

  const workNumber = (id: string | null) => (id ? allWorks.find((w) => w.id === id)?.number : undefined);
  const jobTitle = (j: JobView) => jobTitleOf(j, workNumber(j.workId));
  // Which Claude conversation a run had (docs/WORK_ORDERS.md "Sessions"): a new one, or an earlier run's, continued
  // or copied.
  const sessionSegs = (run: RunView): Seg[] => {
    const { lead, name } = sessionLabel(run, jobs);
    return name ? [{ text: lead }, { text: name, bold: true }] : [{ text: lead }];
  };

  const renderJobs = () => {
    const open = focus === "jobs";
    const pending = jobsP.tab === 0;
    showFilter("jobs", jobsP, jobList);
    const inTab = jobs.filter((j) => ongoing(j) === pending);
    const list = kept("jobs", inTab, (j) => `${jobTitle(j)} ${jobLabel(j)}`);
    jobList.empty = inTab.length && !list.length ? unmatched("jobs") : !project ? "No project yet." : pending ? "Nothing pending." : "No finished jobs yet.";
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
    jobsP.footer = list.length < inTab.length ? `${list.length} of ${inTab.length}` : list.length ? `${list.length} ${pending ? "pending" : "recent"}` : "";
    if (!open) jobsP.node.height = Math.max(1, Math.min(list.length, JOBS_COMPACT)) + 2;
  };

  const selectedJob = () => jobs.find((j) => j.id === jobList.selected?.id) ?? null;

  // A References row for a card: its code and name, its part of the work or its status, its mark as in Cards.
  const cardRef = (id: string, part?: string | null): RefItem => {
    const c = cardById(id);
    return {
      ref: { kind: "card", id },
      kind: "card",
      title: c ? (c.customId ? `${c.customId} ${c.name}` : c.name) : id,
      label: part ? `part: ${part}` : c?.status,
      mark: c ? (c.triage === "needs_human" ? markSeg("waiting") : cardMark(stepOf(settings, c.status))) : undefined,
    };
  };

  // The works a work builds on (docs/WORK_ORDERS.md "Blockers"), as References rows: how each stands as the label.
  const blockerItems = (w: Work | undefined): RefItem[] =>
    w
      ? blockersOf(w, allWorks).map((b) => ({
          ref: { kind: "work", id: b.work.id },
          kind: "work",
          title: `WO-${b.work.number} ${b.work.title}`,
          label: b.state,
          mark: b.state === "waiting" ? markSeg("waiting") : workMark(b.work.status),
        }))
      : [];

  // The Blockers and References sections of `of` (a work, job or card): a row each, as a list's, cut to the panel's
  // width, Blockers first when there are any. j/k in the detail move between them all, enter goes to one.
  const referenceLines = (of: string, items: RefItem[], blockers: RefItem[] = []): Seg[][] => {
    if (of !== refsOf) {
      refsOf = of;
      refAt = 0;
    }
    const all = [...blockers, ...items];
    refs = all.map((i) => i.ref);
    refAt = Math.max(0, Math.min(refAt, refs.length - 1));
    const w = detailWidth();
    const tick = Math.floor(Date.now() / 150);
    const lines: Seg[][] = [];
    // Every pill as wide as the widest, its label centred (an odd space goes on the right).
    const pillW = Math.max(0, ...all.map((it) => (it.pill ? Bun.stringWidth(it.pill.label) : 0)));
    const centred = (label: string) => {
      const room = pillW - Bun.stringWidth(label);
      return " ".repeat(Math.floor(room / 2)) + label + " ".repeat(Math.ceil(room / 2));
    };
    all.forEach((it, i) => {
      if (i === 0 && blockers.length) lines.push([dimSeg("Blockers")]);
      if (i === blockers.length) lines.push(...(blockers.length ? [[]] : []), [dimSeg("References")]);
      const mark = typeof it.mark === "function" ? it.mark(tick) : it.mark;
      const label = it.label ? cut(plain(it.label), 24) : "";
      const right: Seg[] = [...(label ? [dimSeg(` ${label}`)] : []), ...(mark ? [{ text: " " }, mark] : [])];
      // A job's phase as a pill, in its colour in the cost bar.
      const lead: Seg[] = it.pill ? [...pill(centred(it.pill.label), it.pill.color), { text: " " }] : [];
      const room = Math.max(4, w - 8 - segsWidth(right) - segsWidth(lead));
      const title = cut(plain(it.title), room);
      const line: Seg[] = [{ text: "  " }, dimSeg(it.kind.padEnd(6)), ...lead, it.pill ? dimSeg(title) : { text: title }, { text: " ".repeat(Math.max(0, room - Bun.stringWidth(title))) }, ...right];
      refLines.set(line, i);
      lines.push(line);
    });
    return lines;
  };

  // The cards a job names without a work (grouping's, the needs-info comments').
  const payloadCards = (j: Job): string[] => {
    const list = Array.isArray(j.payload.cards) ? (j.payload.cards as unknown[]) : [];
    const ids = list.map((c) => (c && typeof c === "object" && typeof (c as { id?: unknown }).id === "string" ? (c as { id: string }).id : null));
    return [...new Set(ids.filter((id): id is string => !!id))];
  };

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
      const log = jobLog.length ? logRows(jobLog) : [[dimSeg(claude ? "No output yet." : "This job runs in the daemon: it has no Claude output.")]];
      // A learn job's log ends with what it learned.
      if (j.type === "learn" && run && run.outcome !== "running") log.push([], ...learnedLines(run.id));
      setDetails(log, { tail: true });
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
    const result = jobResult(j);
    if (result) lines.push(row("Result", [{ text: result, bold: true }]));
    lines.push(row("Kind", [{ text: claude ? "Claude session" : "in the daemon" }]));
    if (run?.model) lines.push(row("Model", [{ text: plain(run.model) }]));
    if (claude && run) lines.push(row("Session", sessionSegs(run)));
    // What it cost, against its work's budget (finished or not).
    const owner = j.workId ? allWorks.find((x) => x.id === j.workId) : undefined;
    const money = jobMoney({ job: j, work: owner, workJobs: owner ? jobs.filter((x) => x.workId === owner.id) : [], width: detailWidth() });
    if (money.length) lines.push([], ...money);
    if (j.lastError) lines.push([], [{ text: j.state === "waiting" ? "Failed, trying again soon:" : "Last error:", fg: j.state === "failed" ? theme.failure : theme.waiting }], [dimSeg(plain(j.lastError.split("\n")[0]!.slice(0, 300)))]);
    if (j.type === "learn" && run && run.outcome !== "running") lines.push([], ...learnedLines(run.id));
    // Its work and the work's cards, else the cards it was given.
    const jw = j.workId ? allWorks.find((x) => x.id === j.workId) : undefined;
    const items: RefItem[] = jw
      ? [{ ref: { kind: "work", id: jw.id }, kind: "work", title: `WO-${jw.number} ${jw.title}`, label: jw.status, mark: workMark(jw.status) }, ...jw.cards.map((wc) => cardRef(wc.cardId, wc.part))]
      : payloadCards(j).map((id) => cardRef(id));
    if (items.length) lines.push([], ...referenceLines(`job:${j.id}`, items, blockerItems(jw)));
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

  // A Log as rows: Claude's own text (its lines marked TEXT_MARK) drawn as Markdown, as a description is; the rest in
  // the colours its pane shows.
  const logRows = (lines: string[]): Seg[][] => {
    const out: Seg[][] = [];
    for (let i = 0; i < lines.length; ) {
      if (!lines[i]!.startsWith(TEXT_MARK)) {
        out.push(ansiSegs(lines[i++]!).map((s) => ({ ...s, text: plain(s.text) })));
        continue;
      }
      const text: string[] = [];
      while (i < lines.length && lines[i]!.startsWith(TEXT_MARK)) text.push(lines[i++]!.slice(TEXT_MARK.length));
      out.push(...markdownRows(text.join("\n"), { width: detailWidth() }));
    }
    return out;
  };

  // What Claude was given: the prompt, then (under a rule) the system prompt, as written for its last run.
  const renderJobPrompt = (j: JobView) => {
    const run = lastRunOf(j);
    header.content = styled([{ text: plain(jobTitle(j)), bold: true }, dimSeg(`  ${run ? `attempt ${run.attempt} · what Claude was given` : "no runs yet"}`)]);
    if (!run) return setDetails([[dimSeg("It hasn't run yet: its prompt is written when it starts.")]]);
    const got = jobPrompt?.runId === run.id ? jobPrompt : null;
    if (!got) return setDetails([[dimSeg("Loading the prompt…")]]);
    if ("error" in got) return setDetails([[{ text: plain(`Prompt unavailable: ${got.error}`), fg: theme.failure }]]);
    // Each is markdown: drawn as a description is.
    const section = (title: string, text: string | null): Seg[][] => [
      [{ text: title, bold: true, fg: theme.focus }],
      [],
      ...(text?.trim() ? markdownRows(text, { width: detailWidth() }) : [[dimSeg("none")]]),
    ];
    setDetails([...section("Prompt", got.got.prompt), [{ text: RULE }], ...section("System prompt", got.got.system)]);
  };

  // The work's newest run (its knowledge jobs' left out): what `a` attaches to.
  const lastRun = () => {
    const runs = (workView?.jobs ?? []).filter((j) => !KNOWLEDGE_JOB_TYPES.includes(j.type)).flatMap((j) => j.runs.map((r) => ({ ...r, type: j.type })));
    return runs.sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
  };

  // ---------- phases ----------
  // The selected work's phases (phases.ts), as last drawn: the spinner redraws them.
  let shownPhases: Phase[] = [];
  const workPhases = (w: Work): Phase[] => phasesOf(w, workView?.work.id === w.id ? workView.jobs : []);
  // The phase selected: phaseAt, else (or while following) the newest that has started.
  const selectedPhase = (list: Phase[]): Phase | null => {
    const started = list.filter((p) => p.runId);
    if (phaseFollow || !started.some((p) => p.runId === phaseAt)) phaseAt = started.at(-1)?.runId ?? null;
    return started.find((p) => p.runId === phaseAt) ?? null;
  };
  const phaseMark = (p: Phase): Seg => (p.state === "future" ? { text: "○", fg: theme.dim } : markSeg(p.state, ticker.n));
  // The sidebar: each phase's mark and name, a future one dim. The selected one is black on the border's colour, edge to
  // edge, merged into the border and the line (Panel.divider), as the palette's active filter is.
  const drawPhaseList = () => {
    const room = PHASES_W - 1;
    let mark: number | null = null;
    const rows = shownPhases.map((p, i): Seg[] => {
      const name = cut(p.label, room - 4);
      if (p.runId === null || p.runId !== phaseAt) return [{ text: " " }, phaseMark(p), { text: " " }, p.state === "future" ? dimSeg(name) : { text: name }];
      mark = i;
      const bg = detailP.color;
      const text = ` ${phaseMark(p).text} ${name}`;
      return [{ text: text + " ".repeat(Math.max(0, room - Bun.stringWidth(text))), fg: theme.black, bg, bold: true }];
    });
    detailP.divider = { of: phaseSide, mark };
    phaseList.content = styled(...(rows.length ? rows : [[dimSeg(" none yet")]]));
  };
  // A work's Phases tab: the sidebar, then the selected phase's log (followed while it runs).
  const renderPhases = (w: Work) => {
    shownPhases = workPhases(w);
    const p = selectedPhase(shownPhases);
    phaseSide.visible = true;
    drawPhaseList();
    const job = p ? workView?.jobs.find((j) => j.id === p.jobId) : undefined;
    const run = p ? job?.runs.find((r) => r.id === p.runId) : undefined;
    // A lost run that never ended has no time.
    const took = run?.finishedAt ? timeCell("finished", run.finishedAt - run.startedAt) : run?.outcome === "running" ? timeCell("running", Date.now() - run.startedAt) : null;
    header.content = styled([
      { text: plain(`WO-${w.number} ${w.title}`), bold: true },
      dimSeg(p ? `  ${p.label} · attempt ${p.attempt}  ` : "  nothing has run yet"),
      ...(took ? [took] : []),
      ...(run?.costUsd ? [dimSeg(` · $${run.costUsd.toFixed(3)}`)] : []),
    ]);
    if (!p || !job || !run) {
      const hint = w.status === "pending" ? `${keymap.say("factory.go")} starts it.` : `${keymap.say("factory.attach")} attaches to the running stage.`;
      return setDetails([[dimSeg(`No output yet. ${hint}`)]]);
    }
    const lines: Seg[][] = logOf !== run.id ? [[dimSeg("Loading…")]] : logLines.length ? logRows(logLines) : [];
    if (logOf === run.id && !logLines.length) {
      lines.push([dimSeg(run.tmuxSession ? "No output yet." : `${p.label} runs in the daemon: it has no Claude output.`)]);
      const result = jobResult(job);
      if (result && run.outcome === "succeeded") lines.push([{ text: plain(result) }]);
    }
    const error = run.error ?? (run.outcome === "failed" ? job.lastError : null);
    if (error) lines.push([], ...plain(error).split("\n").map((l): Seg[] => [{ text: l, fg: theme.failure }]));
    // A learn run's log ends with what it learned.
    if (job.type === "learn" && run.outcome !== "running" && logOf === run.id) lines.push([], ...learnedLines(run.id));
    setDetails(lines, { tail: true });
  };
  // j/k on the Phases tab: the previous or next phase that has run. Back on the newest, it follows again.
  const movePhase = (d: number) => {
    const started = shownPhases.filter((p) => p.runId);
    if (!started.length) return;
    const at = started.findIndex((p) => p.runId === phaseAt);
    const to = Math.max(0, Math.min((at < 0 ? started.length - 1 : at) + d, started.length - 1));
    phaseAt = started[to]!.runId;
    phaseFollow = to === started.length - 1;
    detailScroll = null;
    renderDetail();
    void loadPhaseLog();
  };
  const onPhases = () => focus === "detail" && detailOf === "work" && detailP.tabs === WORK_TABS_DETAIL && detailP.tab === 1;
  // Into the log, or back to the sidebar: the log's outline goes green, the rest of the panel's border dim green.
  const focusLog = (on: boolean) => {
    logFocus = on;
    detailP.region = on ? details : null;
    renderDetail();
    renderBar();
  };
  // The selected phase's log: fetched once for a finished run, again each time while it runs.
  const loadPhaseLog = async () => {
    const work = detailOf === "work" ? allWorks.find((w) => w.id === works.selected?.id) : undefined;
    if (!work || detailP.tab !== 1) return;
    const p = selectedPhase(workPhases(work));
    if (!p?.runId) {
      logLines = [];
      logOf = null;
      return;
    }
    if (logOf === p.runId && p.state !== "running") return;
    const id = p.runId;
    try {
      const got = (await client.get<{ lines: string[] }>(`/runs/${id}/log?lines=400&ansi=1`)).lines;
      // Another phase was picked meanwhile: its own load draws it.
      if (phaseAt !== id) return;
      logLines = got;
      logOf = id;
    } catch (err) {
      note = errText(err);
    }
    renderDetail();
  };

  const renderWork = (w: Work) => {
    detailP.name = `WO-${w.number}`;
    if (detailP.tabs !== WORK_TABS_DETAIL) {
      detailP.tabs = WORK_TABS_DETAIL;
      detailP.tab = 0;
    }
    if (detailP.tab === 1) return renderPhases(w);
    if (detailP.tab === 2) {
      header.content = styled([{ text: plain(`WO-${w.number} ${w.title}`), bold: true }, dimSeg("  plan")]);
      // The plan is Markdown, drawn as a description is.
      setDetails(planText ? markdownRows(planText, { width: detailWidth() }) : [[dimSeg("No plan yet: Planning writes it.")]]);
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
    // What became of its PR, and whether its worktree is gone (docs/WORK_ORDERS.md "Cleaning up").
    const after = [
      w.prClosedAt ? `PR ${w.prState === "MERGED" ? "merged" : "closed"} ${ago(w.prClosedAt)}` : "",
      w.cleanedAt ? `worktree and local branch removed ${ago(w.cleanedAt)}` : "",
    ].filter(Boolean);
    if (after.length) lines.push([dimSeg(after.join(" · "))], []);
    const retrying = workView?.work.id === w.id ? workView.jobs.find((j) => j.state === "waiting") : undefined;
    if (retrying?.lastError) {
      lines.push(
        [{ text: `${retrying.type} failed (attempt ${retrying.attempts} of ${retrying.maxAttempts}), trying again soon:`, fg: theme.waiting }],
        [dimSeg(plain(retrying.lastError.split("\n")[0]!.slice(0, 200)))],
        [],
      );
    }
    // Its cards, its PR, then its jobs (newest first).
    const items: RefItem[] = w.cards.map((wc) => cardRef(wc.cardId, wc.part));
    if (w.prUrl) items.push({ ref: { kind: "pr", url: w.prUrl }, kind: "PR", title: w.prUrl, label: "opens in the browser" });
    const ownJobs = workView?.work.id === w.id ? [...workView.jobs].sort((a, b) => b.createdAt - a.createdAt) : [];
    // A job's phase as a pill, then when it was made (they're the work's own: no WO-n).
    for (const j of ownJobs) {
      items.push({ ref: { kind: "job", id: j.id }, kind: "job", pill: { label: jobName(j.type), color: jobColor(j.type) }, title: `made ${ago(j.createdAt)}`, label: jobLabel(j) || JOB_STATE[j.state], mark: jobMark(j) });
    }
    lines.push(...referenceLines(`work:${w.id}`, items, blockerItems(w)));
    // Its budget and what its Claude jobs cost, under the stage strip. The budget comes with the works list, so it
    // follows its cards' changes (a card's update reloads the lists).
    const cost = workMoney({ work: w, card: cardById, jobs: workView?.work.id === w.id ? workView.jobs : null, width: detailWidth() });
    // After the strip, how long it has run: its phases, then its other jobs (`[Total 12m + 850ms from jobs]`).
    // Each stage's time has its retries in it, as the total has.
    const own = workView?.work.id === w.id ? workView.jobs : null;
    const times = own ? runTimes(own) : null;
    const total: Seg[] = times && times.phases + times.jobs > 0 ? [dimSeg(`  [Total ${runTime(times.phases)}${times.jobs > 0 ? ` + ${runTime(times.jobs)} from jobs` : ""}]`)] : [];
    if (w.stages.length || cost.length) lines.unshift(...(w.stages.length ? [[...stageStrip(w.stages, own ? timesByType(own) : undefined), ...total]] : []), ...(w.stages.length && cost.length ? [[]] : []), ...cost, []);
    const say = (id: Parameters<typeof keymap.say>[0]) => keymap.say(id);
    if (w.status === "pending")
      lines.push(
        [],
        [dimSeg(`${say("factory.go")} starts it: cards to “ai working”, a worktree, Planning → Development → Testing, then a pushed branch and a PR.`)],
        [dimSeg(`${say("factory.note")} starts it with a note its first Claude run reads.`)],
      );
    else if (w.status === "active")
      lines.push([], [dimSeg(`${say("factory.attach")} attaches to the running stage (q, esc or ctrl-c come back). ${say("factory.stop")} stops it; ${say("factory.cancel")} cancels the work.`)]);
    else if (w.status === "waiting" && w.waitingReason?.startsWith("Blocked: "))
      lines.push([], [dimSeg(`${say("factory.note")} lets it go on with a note: it stacks the works it builds on itself. ${say("factory.cancel")} cancels.`)]);
    else if (w.status === "waiting")
      lines.push(
        [],
        [dimSeg(`${say("factory.go")} retries the failed step; ${say("factory.note")} retries it with a note for the run. ${say("factory.replan")} plans it again. ${say("factory.cancel")} cancels.`)],
      );
    setDetails(lines);
  };

  const renderDetail = () => {
    detailP.textRules = null;
    // Shown again by a work's Phases tab.
    phaseSide.visible = false;
    // Set again by a work's or job's Overview.
    refs = [];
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
    if (card) ensureCard(card);
    if (card && detailP.tab === 1) return renderComments(card);
    if (!card) {
      header.content = styled([dimSeg(project ? "No card selected." : "No project yet.")]);
      setDetails([project ? [dimSeg(`Cards come from the ClickUp folder in settings (${keymap.say("factory.settings")}). ${keymap.say("factory.sync")} syncs now.`)] : [dimSeg(`Onboarding adds one. ${keymap.say("factory.projects")} opens the project list.`)]]);
      return;
    }
    renderCard(card);
  };

  // The width the detail's text has.
  // From the panel's width, which is known before the Phases sidebar's showing or hiding has been laid out.
  const detailWidth = () => Math.max(10, (detailP.node.width ? detailP.node.width - 2 - (phaseSide.visible ? PHASES_W : 0) : details.width || 60) - 2);

  // A picture's rows, as cards shows them: its name, then the picture centred, at its own size within the room there
  // is (no taller than the panel less the line before it and its name's). `key`: its attachment, null when the card
  // has no copy that downloads (the name only). `placed` gets what setDetails draws in its rows.
  const pictureRows = (card: Card, key: string | null, name: string, slot: string, w: number, placed: Map<string, { image: NativeImage; columns: number; rows: number }>) => {
    const rows: Seg[][] = [[dimSeg("[image] "), { text: plain(name) }]];
    if (!key) return rows;
    const got = pictures.get(`${card.id}:${key}`);
    if (got === undefined || got === "loading") {
      ensurePicture(card, key);
      rows.push([dimSeg("loading…")]);
    } else if ("error" in got) rows.push([dimSeg(plain(`couldn't show it: ${got.error}`))]);
    else {
      const size = fitImage({ pixels: got.image, cell: cellSize(renderer), widest: w, tallest: Math.max(3, (details.height || 20) - 2) });
      placed.set(slot, { image: got.image, ...size });
      for (let r = 0; r < size.rows; r++) rows.push([{ text: `${PICTURE}${slot}` }]);
    }
    return rows;
  };

  // A card's Overview, as cards shows one: the status pill, its code and name, what it's filed as (priority, list,
  // assignees) and its link; its fields; then its description, subtasks and checklists, a rule between each.
  const renderCard = (card: Card) => {
    const d = cardDetails.get(card.id);
    const got = d && "got" in d ? d.got : null;
    const step = stepOf(settings, card.status);
    const meta = got ? [got.priority ?? "no priority", got.list, got.assignees.join(", ")].filter(Boolean) : [`updated ${ago(card.dateUpdated)}`];
    header.content = styled(
      [
        ...pill(plain(card.status), step ? pillColor(STEP_PILL[step]) : theme.gone),
        { text: " " },
        { text: plain(card.customId ? `${card.customId} · ${card.name}` : card.name), bold: true },
        dimSeg(`  ${plain(meta.join(" · "))}`),
      ],
      [dimSeg(plain(card.url))],
    );
    const w = detailWidth();
    const row = (k: string, v: Seg[]): Seg[] => [dimSeg(k.padEnd(12)), ...v];
    const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
    // Tags as pills: the needs-info one amber (it waits on someone), the others grey.
    const needsInfo = settings?.triage.needsInfoTag.trim().toLowerCase();
    const tagPills: Seg[] = card.tags.length
      ? card.tags.flatMap((t, i) => [...(i ? [{ text: " " }] : []), ...pill(plain(t), t.toLowerCase() === needsInfo ? theme.waiting : theme.gone)])
      : [dimSeg("none")];
    const work = card.workNumber ? allWorks.find((x) => x.number === card.workNumber) : undefined;
    const lines: Seg[][] = [
      row("Step", [step ? { text: step } : dimSeg("none of factory's steps")]),
      row("Work", card.workNumber ? [{ text: plain(`WO-${card.workNumber}${work ? ` ${work.title}` : ""}`) }] : [dimSeg("none yet")]),
      row("Tags", tagPills),
      // `!= null`: a daemon from before budgets sends none.
      ...(card.budgetUsd != null ? [row("Budget", [{ text: `$${card.budgetUsd}` }])] : []),
      ...(got?.startDate ? [row("Start", [{ text: day(got.startDate) }])] : []),
      ...(got?.dueDate ? [row("Due", [{ text: day(got.dueDate) }])] : []),
      ...(got?.fields ?? []).map((f) => row(cut(plain(f.name), 11), [{ text: plain(f.value) }])),
      row("Updated", [{ text: new Date(card.dateUpdated).toLocaleString() }, dimSeg(` · ${ago(card.dateUpdated)} · synced ${ago(card.syncedAt)}`)]),
    ];
    if (card.triage) {
      lines.push([], [{ text: card.triage === "needs_human" ? "Needs info: " : "Ignored: ", fg: theme.waiting, bold: true }, { text: plain(card.triageNote ?? "") }]);
    }
    // What its work builds on.
    const blockers = blockerItems(work);
    if (blockers.length) lines.push([], ...referenceLines(`card:${card.id}`, [], blockers));
    lines.push([{ text: RULE }]);
    const placed = new Map<string, { image: NativeImage; columns: number; rows: number }>();
    if (!d) lines.push([dimSeg("Loading the description…")]);
    else if (!got) lines.push([{ text: plain(`Details unavailable: ${"error" in d ? d.error : ""}`), fg: theme.failure }]);
    else if (!got.markdown) lines.push([dimSeg("No description.")]);
    else {
      let n = 0;
      lines.push(
        ...markdownRows(got.markdown, {
          width: w,
          image: (src, alt) => {
            const key = attachmentKey(src);
            return pictureRows(card, got.images.includes(key) ? key : null, alt || "image", `description:${n++}`, w, placed);
          },
        }),
      );
    }
    if (got?.subtasks.length) {
      const done = got.subtasks.filter((t) => t.closed).length;
      lines.push([{ text: RULE }], [{ text: "Subtasks", bold: true }, dimSeg(` ${done}/${got.subtasks.length}`)]);
      for (const t of got.subtasks) {
        const status = plain(t.status);
        const name = cut(plain(t.name), Math.max(4, w - 3 - Bun.stringWidth(status)));
        const gap = Math.max(1, w - 2 - Bun.stringWidth(name) - Bun.stringWidth(status));
        lines.push([dimSeg("• "), t.closed ? dimSeg(name) : { text: name }, { text: " ".repeat(gap) }, dimSeg(status)]);
      }
    }
    for (const c of got?.checklists ?? []) {
      const done = c.items.filter((i) => i.resolved).length;
      lines.push([{ text: RULE }], [{ text: plain(c.name || "Checklist"), bold: true }, dimSeg(` ${done}/${c.items.length}`)]);
      for (const i of c.items) lines.push([dimSeg(i.resolved ? "☑ " : "☐ "), i.resolved ? dimSeg(plain(i.name)) : { text: plain(i.name) }]);
    }
    lines.push(
      [],
      [dimSeg(card.triage === "needs_human" ? `Answer on the card in ClickUp; its next change is grouped again. ${keymap.say("factory.open")} opens it.` : `${keymap.say("factory.open")} opens it in the browser.`)],
    );
    placing = placed;
    setDetails(lines);
    placing = new Map();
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
        c.images.forEach((m, n) => rows.push(...pictureRows(card, m.key, m.name, `${c.id}:${n}`, w, placed)));
      });
      rows.push([], [dimSeg("end of thread")]);
    }
    placing = placed;
    setDetails(rows);
    placing = new Map();
  };

  // The detail panel's text, wrapped to rows and scrolled (detailScroll). RULE rows become separators joined to the
  // border; References rows (refLines) are one row each, the cursor's with the quiet background. `tail`: a log, shown
  // from its end while it isn't scrolled.
  const setDetails = (lines: Seg[][], o: { tail?: boolean } = {}) => {
    const w = detailWidth();
    const rows: Seg[][] = [];
    const refRows: number[] = [];
    for (const l of lines) {
      const ref = refLines.get(l);
      if (ref !== undefined) refRows[ref] = rows.length;
      if (ref !== undefined || marker(l) || !l.length) rows.push(l);
      else rows.push(...wrapSegs(l, w, contOf(l)));
    }
    const height = Math.max(1, details.height || 20);
    detailMax = Math.max(0, rows.length - height);
    const cursor = refs.length ? refRows[refAt] : undefined;
    // The cursor moved: its row comes into view, scrolling no more than that takes.
    if (revealRef && cursor !== undefined) {
      const top = Math.max(0, Math.min(detailScroll ?? 0, detailMax));
      if (cursor < top) detailScroll = cursor;
      else if (cursor >= top + height) detailScroll = cursor - height + 1;
    }
    revealRef = false;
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
    // The cursor's row: the quiet background across the panel, as a list's (fainter while the detail isn't focused).
    const lit = (r: Seg[]): Seg[] => {
      const bg = focus === "detail" ? theme.quiet : theme.quieter;
      // A cell with its own background (a pill) keeps it.
      return [...r.map((x) => ({ ...x, bg: x.bg ?? bg })), { text: " ".repeat(Math.max(0, w - segsWidth(r))), bg }];
    };
    details.content = styled(...shown.map((r, n) => (marker(r) ? pictureRow(detailFirst + n) : detailFirst + n === cursor ? lit(r) : r)));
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

  // Reads the card's comments and details unless they're known for it as it is now; `force` reads them again.
  const ensureCard = (card: Card, force = false) => {
    const known = (m: Map<string, { at: number }>) => m.get(card.id)?.at === card.dateUpdated;
    if (!project || loadingCards.has(card.id) || (!force && known(comments) && known(cardDetails))) return;
    if (cardTimer) clearTimeout(cardTimer);
    const projectId = project.id;
    const at = card.dateUpdated;
    // A moment after the cursor stops, so j-j-j doesn't read every card on the way.
    cardTimer = setTimeout(async () => {
      loadingCards.add(card.id);
      const base = `/projects/${projectId}/cards/${card.id}`;
      await Promise.all([
        client.get<CardComment[]>(`${base}/comments`).then(
          (list) => comments.set(card.id, { at, list }),
          (err) => comments.set(card.id, { at, error: errText(err) }),
        ),
        client.get<CardDetail>(`${base}/detail`).then(
          (got) => cardDetails.set(card.id, { at, got }),
          (err) => cardDetails.set(card.id, { at, error: errText(err) }),
        ),
      ]);
      loadingCards.delete(card.id);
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
      logFocus
        ? [
            [H("factory.left"), "phases"],
            [keymap.pair("move.down", "move.up"), "scroll"],
            [keymap.pair("move.page-down", "move.page-up"), "page"],
            [keymap.pair("move.top", "move.bottom"), "top/end"],
          ]
        : onPhases()
        ? [
            [H("factory.left"), "back"],
            [keymap.pair("move.down", "move.up"), "phases"],
            ["enter", "log"],
            [keymap.pair("factory.tab-prev", "factory.tab-next"), "tab"],
          ]
        : focus === "detail"
        ? [
            [H("factory.left"), "back"],
            ...((refs.length ? [[keymap.pair("move.down", "move.up"), "references"], ["enter", "go to it"]] : [[keymap.pair("move.down", "move.up"), "scroll"]]) as [string, string][]),
            [keymap.pair("factory.tab-prev", "factory.tab-next"), "tab"],
            [H("factory.open"), "open"],
          ]
        : focus === "project"
          ? [["enter", "switch project"]]
          : [[keymap.pair("move.down", "move.up"), "move"], [H("factory.filter"), "filter"], ...(filters[focus as Section] !== null ? [["esc", "clear filter"] as [string, string]] : []), [keymap.pair("factory.tab-prev", "factory.tab-next"), "tab"], ...(detailP.tabs.length > 1 ? [[keymap.pair("factory.detail-tab-prev", "factory.detail-tab-next"), "detail tab"] as [string, string]] : []), [keymap.pair("factory.detail-down", "factory.detail-up"), "scroll detail"], ["enter", "details"], [H("factory.open"), "open"]];
    if (detailOf === "job") {
      const j = selectedJob();
      if (j?.runs.some((r) => r.tmuxSession)) k.push([H("factory.attach"), "attach"]);
      if (j?.state === "failed") k.push([H("factory.go"), "retry"]);
    }
    if (detailOf === "work" && works.selected) {
      const w = allWorks.find((x) => x.id === works.selected!.id);
      if (w?.status === "pending") k.push([H("factory.go"), "go"], [H("factory.note"), "go with a note"]);
      if (w?.status === "active") k.push([H("factory.attach"), "attach"], [H("factory.stop"), "stop"]);
      if (w?.status === "waiting" && w.waitingReason?.startsWith("Blocked: ")) k.push([H("factory.note"), "go on with a note"]);
      else if (w?.status === "waiting") k.push([H("factory.go"), "retry"], [H("factory.note"), "retry with a note"], [H("factory.replan"), "plan again"]);
      if (w && w.status !== "delivered" && w.status !== "cancelled") k.push([H("factory.cancel"), "cancel"]);
    }
    const can = travel?.();
    if (can?.back || can?.forward) k.push([keymap.pair("app.back", "app.forward"), "back/forward"]);
    k.push([H("factory.sync"), "sync"], [H("factory.regroup"), "regroup"], [H("factory.settings"), "settings"], [H("factory.projects"), "projects"], [H("app.screens"), "screens"], [H("app.quit"), "quit"]);
    const state: string[] = [];
    if (project) state.push(project.name);
    if (syncing) state.push("syncing…");
    else if (sync?.lastFinishedAt) state.push(`synced ${ago(sync.lastFinishedAt)}`);
    const g = grouping();
    if (settings && !settings.triage.autoGroup) state.push("grouping: manual");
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
    const typed = typing ? keys(["type", "filter"], [keymap.pair("typing.next", "typing.prev"), "move"], ["enter", "keep it"], ["esc", "clear it"]) : null;
    bar.set({ error: error ? plain(error) : undefined, keys: typed ?? keys([H("app.search"), "search"], [H("app.help"), "keys"], ...k), state });
  };

  const setFocus = (f: Focus) => {
    // Typing ends when you leave that list; its filter stays.
    if (typing && typing !== f) {
      const s = typing;
      typing = null;
      renderSection(s);
    }
    focus = f;
    if (f !== "detail") lastLeft = f;
    if (f !== "detail" && logFocus) {
      logFocus = false;
      detailP.region = null;
    }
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
    // The References cursor lights up with the detail's focus.
    if (f === "detail") renderDetail();
    if (f === "works" || f === "cards" || f === "jobs") {
      const of = f === "works" ? "work" : f === "jobs" ? "job" : "card";
      if (of !== detailOf) detailScroll = null;
      detailOf = of;
      renderDetail();
      if (f === "jobs") void loadJobLog();
      // Its jobs, for its References.
      if (f === "works") void loadWork();
    }
    renderBar();
    moved(true);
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

  // The selected work's details, and its Phases or Plan when that tab is open.
  const loadWork = async () => {
    const id = detailOf === "work" ? works.selected?.id : undefined;
    if (!id) {
      workView = null;
      return;
    }
    try {
      workView = await client.get<WorkView>(`/works/${id}`);
      if (detailP.tab === 1) await loadPhaseLog();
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
      jobLog = (await client.get<{ lines: string[] }>(`/runs/${run.id}/log?lines=400&ansi=1`)).lines;
    } catch (err) {
      note = errText(err);
    }
    renderDetail();
  };

  // What the selected learn job's last run learned, then the detail again.
  const loadLearned = async (runId: string) => {
    if (learning.has(runId)) return;
    learning.add(runId);
    try {
      learned.set(runId, { at: Date.now(), got: await client.get<RunLearned>(`/runs/${runId}/learned`) });
    } catch (err) {
      learned.set(runId, { at: Date.now(), error: errText(err) });
    } finally {
      learning.delete(runId);
    }
    // The job's detail, or the work's Phases log, may show it.
    if ((detailOf === "job" && selectedJob() && lastRunOf(selectedJob()!)?.id === runId) || (detailOf === "work" && phaseAt === runId)) renderDetail();
  };
  // The Learned section of a learn job: each change, what it is and where it stands, then what it confirmed.
  const learnedLines = (runId: string): Seg[][] => {
    const got = learned.get(runId);
    if (!got || Date.now() - got.at > 10_000) void loadLearned(runId);
    if (!got) return [[dimSeg("Learned")], [dimSeg("  loading…")]];
    if ("error" in got) return [[dimSeg("Learned")], [dimSeg(`  ${plain(got.error)}`)]];
    const { changes, confirmed } = got.got;
    if (!changes.length && !confirmed.length) return [[dimSeg("Learned")], [dimSeg("  nothing new")]];
    const room = Math.max(20, detailWidth() - 30);
    const verb = (c: RunLearned["changes"][number]) => (c.after.kind === "setting" ? "setting" : c.action === "add" ? "added" : c.action === "archive" ? "archived" : "edited");
    const what = (c: RunLearned["changes"][number]) =>
      c.after.kind === "setting" ? `${c.after.title} = ${c.after.body.split("\n")[0] || "(empty)"}` : `${c.after.kind} · ${c.after.title}`;
    const state = (c: RunLearned["changes"][number]): Seg[] =>
      c.state === "proposed"
        ? [{ text: "  waits for you", fg: theme.waiting }]
        : c.state === "approved"
          ? [{ text: "  approved", fg: theme.focus }]
          : c.state === "rejected"
            ? [dimSeg("  turned down")]
            : [];
    return [
      [dimSeg("Learned")],
      ...changes.map((c): Seg[] => [dimSeg(`  ${verb(c).padEnd(10)}`), { text: cut(plain(what(c)), room) }, ...state(c)]),
      ...confirmed.map((e): Seg[] => [dimSeg(`  ${"confirmed".padEnd(10)}`), { text: cut(plain(e.title), room) }]),
    ];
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

  // Retries a waiting work's failed stage, or starts a pending one, with a note its next Claude run reads. A work blocked
  // because the works it builds on are separate branches in review goes on and stacks them.
  const withNote = async () => {
    const w = selectedWork();
    if (!w || (w.status !== "pending" && w.status !== "waiting") || modals.open) return;
    const blocked = w.status === "waiting" && !!w.waitingReason?.startsWith("Blocked: ");
    const verb = w.status === "pending" ? "Start" : "Retry";
    const text = await modals.text(`${verb} WO-${w.number} with a note`, {
      note: [
        [{ text: w.status === "pending" ? "Planning reads it first; Development carries on its conversation." : "The stage that runs next reads it, before its plan and instructions." }],
        ...(blocked ? [[{ text: "It's blocked: with a note, it goes on and stacks the works it builds on.", fg: theme.waiting }]] : []),
      ],
      placeholder: blocked ? "e.g. stack the PRs yourself and go on" : "what it should know or do",
      validate: (s) => (s.trim() ? null : "Write the note, or esc for a plain retry with r."),
    });
    if (text === null) return;
    try {
      await client.post(`/works/${w.id}/${w.status === "pending" ? "go" : "retry"}`, { note: text });
      followWork = w.id;
      note = `WO-${w.number} ${w.status === "pending" ? "started" : blocked ? "goes on, stacking what it builds on" : "retried"}, with your note`;
    } catch (err) {
      note = errText(err);
    }
    renderBar();
  };

  // Stops the work's running Claude stage after asking; the work waits, and going on runs the stage again.
  const stopWork = async () => {
    const w = selectedWork();
    if (!w || w.status !== "active" || modals.open) return;
    const ok = await modals.confirm(
      `Stop WO-${w.number}?`,
      [
        [{ text: "Its running stage ends now. What it changed so far stays in the worktree." }],
        [dimSeg(`The work waits: ${keymap.say("factory.go")} runs the stage again, ${keymap.say("factory.note")} with a note.`)],
      ],
      "Stop it",
      "Keep running",
      { safe: true },
    );
    if (!ok) return;
    try {
      await client.post(`/works/${w.id}/stop`);
      followWork = w.id;
      note = `WO-${w.number} stopping`;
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

  // Whether cards are grouped on their own, or only when you regroup (settings: triage.autoGroup).
  const autoGroup = async () => {
    if (!project || !settings || modals.open) return;
    const on = settings.triage.autoGroup;
    const v = await modals.pick(
      "Group cards on their own?",
      [
        { label: "On", hint: "after each sync, and when settings change", value: true, current: on },
        { label: "Off", hint: `only when you regroup (${keymap.say("factory.regroup")})`, value: false, current: !on },
      ],
      { note: [[dimSeg("Turn it off while you restore a snapshot or move cards by hand, so grouping doesn't start on cards that are midway.")]], tone: "ask" },
    );
    if (v === null || v === on) return;
    try {
      await client.patch(`/projects/${project.id}/settings`, { triage: { autoGroup: v } });
      note = v ? "automatic grouping on" : "automatic grouping off";
      await reload();
    } catch (err) {
      note = errText(err);
    }
    renderBar();
  };

  // Goes to what a search found: its panel, on a tab that has it. One step back and forward.
  const open = async (t: Target) => {
    holding++;
    try {
      await openIn(t);
    } finally {
      holding--;
    }
    moved(true);
  };
  const openIn = async (t: Target) => {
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
      reveal("cards", cards, t.id);
    } else if (t.kind === "work") {
      followWork = null;
      const status = allWorks.find((w) => w.id === t.id)!.status;
      worksP.setTab(WORK_TABS.findIndex((x) => x.statuses.includes(status)));
      renderWorks();
      setFocus("works");
      reveal("works", works, t.id);
      void loadWork();
    } else {
      jobsP.setTab(ongoing(jobs.find((j) => j.id === t.id)!) ? 0 : 1);
      renderJobs();
      setFocus("jobs");
      reveal("jobs", jobList, t.id);
    }
  };
  // Selects `id` in the list, clearing the list's filter when it hides it.
  const reveal = (s: Section, l: RowList, id: string) => {
    l.select(id);
    if (l.selected?.id === id || filters[s] === null) return;
    filters[s] = null;
    renderSection(s);
    l.select(id);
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

  // ---------- back and forward ----------
  type Spot = {
    project: string;
    focus: Focus;
    lastLeft: Exclude<Focus, "detail">;
    detailOf: "card" | "work" | "job";
    card?: string;
    work?: string;
    job?: string;
    tabs: [number, number, number];
    detailTab: number;
    scroll: number | null;
    refsOf: string;
    refAt: number;
  };
  // What you're looking at: the project's panel, or the card, work or job in the detail.
  const place: Screen["place"] = () => {
    if (!project) return { key: "", state: null, blank: true };
    const ids = { card: cards.selected?.id, work: works.selected?.id, job: jobList.selected?.id };
    const on = focus === "project" ? "project" : `${detailOf}:${ids[detailOf] ?? ""}`;
    const state: Spot = {
      project: project.id,
      focus,
      lastLeft,
      detailOf,
      ...ids,
      tabs: [cardsP.tab, worksP.tab, jobsP.tab],
      detailTab: detailP.tab,
      scroll: detailScroll,
      refsOf,
      refAt,
    };
    return { key: `${project.id}|${on}`, state, blank: focus !== "project" && !ids[detailOf] };
  };
  // Puts it back as it was: the project, each panel's tab and row, the focus, the detail's tab, scroll and cursor.
  const restore = async (raw: unknown) => {
    const s = raw as Spot | null;
    await loaded.promise;
    if (!s) return;
    if (s.project !== project?.id) {
      const p = projects.find((x) => x.id === s.project);
      if (!p) {
        note = "that project is gone";
        return renderBar();
      }
      await useProject(p);
    }
    followWork = null;
    cardsP.setTab(s.tabs[0]);
    renderCards();
    worksP.setTab(s.tabs[1]);
    renderWorks();
    jobsP.setTab(s.tabs[2]);
    renderJobs();
    if (s.card) cards.select(s.card);
    if (s.work) works.select(s.work);
    if (s.job) jobList.select(s.job);
    // What the detail shows has moved to another tab since (or is gone: open says so).
    const id = s[s.detailOf];
    const list = s.detailOf === "card" ? cards : s.detailOf === "work" ? works : jobList;
    if (s.focus !== "project" && id && list.selected?.id !== id) await openIn({ kind: s.detailOf, id });
    lastLeft = s.lastLeft;
    detailOf = s.detailOf;
    setFocus(s.focus);
    detailOf = s.detailOf;
    renderDetail();
    if (s.detailTab < detailP.tabs.length) detailP.tab = s.detailTab;
    detailScroll = s.scroll;
    refsOf = s.refsOf;
    refAt = s.refAt;
    revealRef = true;
    renderDetail();
    renderBar();
    if (detailOf === "work") void loadWork();
    if (detailOf === "job") void loadJobLog();
  };

  // The reference the detail's cursor is on, while the detail has the keys.
  const currentRef = () => (focus === "detail" ? refs[refAt] : undefined);
  // Goes to it: a card, work or job in its panel, a PR in the browser.
  const goRef = () => {
    const r = currentRef();
    if (!r) return;
    if (r.kind === "pr") return openUrl(r.url);
    void open({ kind: r.kind, id: r.id });
  };

  const openCard = () => {
    // The reference under the cursor; else, from a work, its PR once there is one, else its first card.
    const r = currentRef();
    if (r) {
      const url = r.kind === "pr" ? r.url : r.kind === "card" ? cardById(r.id)?.url : r.kind === "work" ? allWorks.find((x) => x.id === r.id)?.prUrl : undefined;
      return url ? openUrl(url) : undefined;
    }
    const w = detailOf === "work" ? allWorks.find((x) => x.id === works.selected?.id) : undefined;
    const id = w ? w.cards[0]?.cardId : cards.selected?.id;
    const url = w?.prUrl ?? (id ? cardById(id)?.url : undefined);
    if (url) openUrl(url);
  };
  const openUrl = (url: string) => {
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
    logFocus = false;
    detailP.region = null;
    if (detailOf === "card") {
      const card = cards.selected ? cardById(cards.selected.id) : undefined;
      if (card && detailP.tab === 1) ensureCard(card, true);
    }
    renderDetail();
    renderBar();
    if (detailOf === "work") void loadWork();
    if (detailOf === "job") void loadJobLog();
    moved();
  };

  // ---------- keys ----------
  // Moving: in the detail, the cursor goes from one reference to the next where there are some (a work's or job's
  // Overview), else the text scrolls; elsewhere the focused list moves.
  const moveBy = (d: number) => {
    if (focus === "project") return;
    if (onPhases()) return logFocus ? scrollDetail(d) : movePhase(d);
    if (focus === "detail" && refs.length) {
      refAt = Math.max(0, Math.min(refAt + d, refs.length - 1));
      revealRef = true;
      renderDetail();
      return moved();
    }
    if (focus === "detail") return scrollDetail(d);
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
    moved();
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
        if (onPhases() && phaseAt) return focusLog(true);
        return setFocus("detail");
      case "factory.left":
        if (logFocus) return focusLog(false);
        return setFocus(lastLeft);
      case "factory.filter": {
        const s = sectionOf(focus);
        if (!s) return;
        typing = s;
        filters[s] ??= "";
        renderSection(s);
        return renderBar();
      }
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
      // Go on: a pending work starts, a waiting one's failed stage runs again, a failed job runs again.
      case "factory.go":
        if (detailOf === "work") void workAction(selectedWork()?.status === "waiting" ? "retry" : "go");
        else if (detailOf === "job") void retryJob();
        return;
      case "factory.stop":
        if (detailOf === "work") void stopWork();
        return;
      case "factory.cancel":
        if (detailOf === "work") void workAction("cancel");
        return;
      case "factory.replan":
        if (detailOf === "work") void replan();
        return;
      case "factory.note":
        if (detailOf === "work") void withNote();
        return;
      case "factory.attach":
        if (detailOf === "work") void attach();
        else if (detailOf === "job") void attachJob();
        return;
      case "factory.regroup":
        return void regroup();
      case "factory.auto-group":
        return void autoGroup();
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
  // A section's lists, drawn again (with what the detail shows of them).
  const renderSection = (s: Section) => {
    if (s === "cards") return renderCards();
    if (s === "works") renderWorks();
    else renderJobs();
    renderDetail();
  };
  // While a filter is typed in: the text, moving in the list, enter keeps it, esc clears it.
  const typed = new Keys(() => {});
  const typeKey = (s: Section, key: KeyEvent) => {
    const id = typed.press("typing", key);
    if (id === "waiting") return;
    const f = filters[s] ?? "";
    if (id === "typing.next" || id === "typing.prev") return (s === "cards" ? cards : s === "works" ? works : jobList).move(id === "typing.next" ? 1 : -1);
    if (id === "typing.delete-word") filters[s] = f.replace(/\S*\s*$/, "");
    else if (key.name === "escape") {
      typing = null;
      filters[s] = null;
    } else if (key.name === "return" || key.name === "enter") {
      typing = null;
      if (!f.trim()) filters[s] = null;
    } else if (key.name === "backspace") filters[s] = f.slice(0, -1);
    else if (!key.ctrl && !key.meta && key.sequence.length === 1 && key.sequence >= " " && key.sequence !== "\x7f") filters[s] = f + key.sequence;
    else return;
    renderSection(s);
    renderBar();
  };
  // The keys that are no action's: a popup's, a filter's, esc, tab and enter.
  const onKey = (key: KeyEvent) => {
    if (modals.key(key)) return;
    if (typing) return typeKey(typing, key);
    if (key.name === "escape" && logFocus) return focusLog(false);
    if (key.name === "escape") {
      // Clears the filter of the list you're in, and only that one.
      const s = sectionOf(focus);
      if (s && filters[s] !== null) {
        filters[s] = null;
        renderSection(s);
        renderBar();
      }
      return;
    }
    if (key.name === "tab") setFocus(focus === "detail" ? lastLeft : "detail");
    else if (key.name === "return" || key.name === "enter") {
      if (focus === "project") void pickProject();
      else if ((focus === "cards" && cards.selected) || (focus === "works" && works.selected) || (focus === "jobs" && jobList.selected)) setFocus("detail");
      else if (onPhases()) {
        if (phaseAt && !logFocus) focusLog(true);
      } else if (focus === "detail") goRef();
    }
  };
  cards.onMove = () => {
    if (focus === "cards") detailOf = "card";
    detailScroll = null;
    renderDetail();
    moved();
  };
  jobList.onMove = () => {
    if (focus === "jobs") detailOf = "job";
    detailScroll = null;
    jobLog = [];
    renderDetail();
    renderBar();
    void loadJobLog();
    moved();
  };
  works.onMove = () => {
    if (focus === "works") detailOf = "work";
    detailScroll = null;
    logLines = [];
    logOf = null;
    phaseAt = null;
    phaseFollow = true;
    logFocus = false;
    detailP.region = null;
    planText = "";
    renderDetail();
    void loadWork();
    moved();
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
  // The Phases sidebar's spinner turns while a phase runs.
  const offTick = ticker.on(() => {
    if (parent.visible && phaseSide.visible && shownPhases.some((p) => p.state === "running")) drawPhaseList();
  });
  // An open Phases or Log tab follows the run.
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
      { keys: ["enter"], name: "Open, switch project, or go to a reference" },
      { keys: ["tab"], name: "Into the detail panel and back" },
      { keys: ["esc"], name: "Clear the focused list's filter" },
    ],
    act,
    key: onKey,
    paste: (text) => {
      if (modals.paste(text) || !typing) return;
      filters[typing] = (filters[typing] ?? "") + text.replace(/\s+/g, " ");
      renderSection(typing);
    },
    busy: () => modals.open || typing !== null,
    open,
    run,
    place,
    restore,
    say: (text) => {
      note = text;
      renderBar();
    },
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
      offTick();
      if (reloadTimer) clearTimeout(reloadTimer);
      if (cardTimer) clearTimeout(cardTimer);
      typed.forget();
      jobList.destroy();
      works.destroy();
      cards.destroy();
    },
  };
}
