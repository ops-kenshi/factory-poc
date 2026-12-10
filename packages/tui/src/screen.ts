// The main screen (plan "TUI → Main screen"), in the look of docs/tui-theme.md:
//
//   [1] Project          │ [0] Card            Overview
//   [2] Works            │  pill · title · meta
//   [3] Cards            │
//                        │  ├────────────┤
//                        │  details
//   keys                                  [ project · synced 2m ago ]
//
// Both lists are live: they reload on the daemon's events (SSE).
import { attachArgv } from "@factory/agent";
import {
  type Artifact,
  type Card,
  type DaemonClient,
  type FactoryEvent,
  type Job,
  type MachineConfig,
  type Project,
  type Run,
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
  dimSeg,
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
} from "@factory/tui-kit";
import { BoxRenderable, type CliRenderer, type KeyEvent, TextRenderable } from "@opentui/core";
import { homedir } from "node:os";
import { onboard } from "./onboarding.ts";
import { editSettings } from "./settings-page.ts";

type Focus = "project" | "works" | "cards" | "detail";
type JobView = Job & { runs: Run[] };
type WorkView = { work: Work; jobs: JobView[]; artifacts: (Omit<Artifact, "content"> & { size: number })[] };
const WORK_TABS_DETAIL = ["Overview", "Log", "Plan"];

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

export function mountScreen(renderer: CliRenderer, client: DaemonClient, config: MachineConfig, o: { cwd: string; onQuit: () => void }) {
  // ---------- layout ----------
  const root = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", height: "100%" });
  const body = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const left = new BoxRenderable(renderer, { flexDirection: "column", width: "42%", minWidth: 34, maxWidth: 72 });
  // Like lazygit's Status panel: one row, the project you're on; enter switches.
  const projectP = new Panel(renderer, { name: "Project", key: "1", box: { height: 3, flexShrink: 0 } });
  const projectLine = new TextRenderable(renderer, { content: "", paddingX: 1, wrapMode: "none" });
  projectP.add(projectLine);
  const worksP = new Panel(renderer, { name: "Works", key: "2", tabs: WORK_TABS.map((t) => t.name), box: { flexGrow: 1 } });
  const works = new RowList(renderer);
  worksP.add(works.node);
  worksP.scrollsWith(works);
  const cardsP = new Panel(renderer, { name: "Cards", key: "3", tabs: ["Unassigned", "Needs info", "All"], box: { flexGrow: 3 } });
  const cards = new RowList(renderer);
  cardsP.add(cards.node);
  cardsP.scrollsWith(cards);
  left.add(projectP.node);
  left.add(worksP.node);
  left.add(cardsP.node);

  const detailP = new Panel(renderer, { name: "Card", key: "0", tabs: ["Overview"], box: { flexGrow: 1 } });
  const header = new TextRenderable(renderer, { content: "", flexShrink: 0, paddingX: 1, wrapMode: "none" });
  const details = new TextRenderable(renderer, { content: "", flexGrow: 1, paddingX: 1, wrapMode: "word" });
  detailP.add(header);
  detailP.add(detailP.rule());
  detailP.add(details);

  body.add(left);
  body.add(detailP.node);
  const bar = new Bar(renderer);
  root.add(body);
  root.add(bar.node);
  renderer.root.add(root);
  const modals = new Modals(renderer, root);

  // ---------- state ----------
  let projects: Project[] = [];
  let project: Project | null = null;
  let settings: Settings | null = null;
  let allCards: Card[] = [];
  let allWorks: Work[] = [];
  let jobs: JobView[] = [];
  // What the detail panel shows: the last list moved in.
  let detailOf: "card" | "work" = "card";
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
          : "Set the “ready for ai” status in settings (,)."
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
    const g = grouping();
    works.empty = !project
      ? "No project yet."
      : g && (g.state === "leased" || g.state === "queued")
        ? "Grouping ready-for-ai cards into works…"
        : worksP.tab === 0
          ? "No pending works. Ready-for-ai cards are grouped after each sync; R regroups."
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

  const lastRun = () => {
    const runs = (workView?.jobs ?? []).flatMap((j) => j.runs.map((r) => ({ ...r, type: j.type })));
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
      const rows = Math.max(1, details.height || 20);
      details.content =
        detailP.tab === 1
          ? styled(...(logLines.length ? logLines.slice(-rows).map((l) => [{ text: plain(l) }]) : [[dimSeg("No output yet. a attaches to the running stage.")]]))
          : styled(...(planText ? planText.split("\n").map((l) => [{ text: plain(l) }]) : [[dimSeg("No plan yet: Planning writes it.")]]));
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
    if (w.prUrl) lines.push([dimSeg("PR  "), { text: plain(w.prUrl) }, dimSeg("  (o opens it)")], []);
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
    if (w.status === "pending") lines.push([], [dimSeg("g starts it: cards to “ai working”, a worktree, Planning → Development → Testing, then a pushed branch and a PR.")]);
    else if (w.status === "active") lines.push([], [dimSeg("a attaches to the running stage (q, esc or ctrl-c come back). x cancels.")]);
    else if (w.status === "waiting") lines.push([], [dimSeg("r retries the failed step. x cancels.")]);
    details.content = styled(...lines);
  };

  const renderDetail = () => {
    const work = detailOf === "work" ? allWorks.find((w) => w.id === works.selected?.id) : undefined;
    if (work) return renderWork(work);
    detailP.name = "Card";
    if (detailP.tabs === WORK_TABS_DETAIL) {
      detailP.tabs = ["Overview"];
      detailP.tab = 0;
    }
    const card = allCards.find((c) => c.id === cards.selected?.id);
    if (!card) {
      header.content = styled([dimSeg(project ? "No card selected." : "No project yet.")]);
      details.content = styled(
        project
          ? [dimSeg("Cards come from the ClickUp folder in settings (,). s syncs now.")]
          : [dimSeg("Onboarding adds one. p opens the project list.")],
      );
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
    details.content = styled(
      row("Status", card.status),
      row("Step", step ?? "none of factory's steps"),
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
      [dimSeg(card.triage === "needs_human" ? "Answer on the card in ClickUp; its next change is grouped again. o opens it." : "o opens it in the browser.")],
    );
  };

  const renderProject = () => {
    if (!project) {
      projectLine.content = styled([dimSeg("No project yet")]);
      return;
    }
    const folder = settings?.clickup.folderName;
    projectLine.content = styled([{ text: plain(project.name), bold: true }, ...(folder ? [dimSeg(" → "), { text: plain(folder) }] : []), dimSeg(`  ${plain(tildify(project.repoPath, homedir()))}`)]);
  };

  const renderBar = () => {
    const k: [string, string][] =
      focus === "detail"
        ? [["h", "back"], ["o", "open"]]
        : focus === "project"
          ? [["enter", "switch project"]]
          : [["j/k", "move"], ["[/]", "tab"], ["enter", "details"], ["o", "open"]];
    if (detailOf === "work" && works.selected) {
      const w = allWorks.find((x) => x.id === works.selected!.id);
      if (w?.status === "pending") k.push(["g", "go"]);
      if (w?.status === "active") k.push(["a", "attach"]);
      if (w?.status === "waiting") k.push(["r", "retry"]);
      if (w && w.status !== "delivered" && w.status !== "cancelled") k.push(["x", "cancel"]);
    }
    k.push(["s", "sync"], ["R", "regroup"], [",", "settings"], ["p", "projects"], ["q", "quit"]);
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
          ? `grouping failed: ${(g.lastError ?? "").split("\n")[0]} (R tries again)`
          : undefined;
    bar.set({ error: error ? plain(error) : undefined, keys: keys(...k), state });
  };

  const setFocus = (f: Focus) => {
    focus = f;
    if (f !== "detail") lastLeft = f;
    projectP.focused = f === "project";
    worksP.focused = f === "works";
    cardsP.focused = f === "cards";
    detailP.focused = f === "detail";
    works.focused = f === "works";
    cards.focused = f === "cards";
    worksP.node.flexGrow = f === "works" ? 3 : 1;
    cardsP.node.flexGrow = f === "works" ? 1 : 3;
    if (f === "works" || f === "cards") {
      detailOf = f === "works" ? "work" : "card";
      renderDetail();
    }
    renderBar();
  };

  // ---------- data ----------
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  const reload = async () => {
    renderProject();
    if (!project) {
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
        client.get<JobView[]>(`/projects/${id}/jobs?limit=10`),
      ]);
      connected = true;
    } catch (err) {
      note = errText(err);
    }
    renderProject();
    renderWorks();
    renderCards();
    renderBar();
    void loadWork();
  };
  const reloadSoon = () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void reload(), 250);
  };

  const useProject = async (p: Project | null) => {
    project = p;
    settings = null;
    allCards = [];
    allWorks = [];
    jobs = [];
    sync = null;
    await reload();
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
    const created = await modals.run(() => onboard(modals, client, { cwd: o.cwd, existing: projects }));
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
      await client.post(`/works/${w.id}/${action}`);
      followWork = w.id;
      note = action === "go" ? `WO-${w.number} started` : action === "cancel" ? `WO-${w.number} cancelled` : `WO-${w.number} retrying`;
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

  // ---------- keys ----------
  renderer.keyInput.on("keypress", (key: KeyEvent) => {
    if (modals.key(key)) return key.preventDefault();
    const k = key.shift && key.name.length === 1 ? key.name.toUpperCase() : key.name;
    let handled = true;
    switch (k) {
      case "q":
        o.onQuit();
        break;
      case "1":
        setFocus("project");
        break;
      case "2":
        setFocus("works");
        break;
      case "3":
        setFocus("cards");
        break;
      case "0":
      case "l":
      case "right":
        setFocus("detail");
        break;
      case "h":
      case "left":
        setFocus(lastLeft);
        break;
      case "tab":
        setFocus(focus === "detail" ? lastLeft : "detail");
        break;
      case "return":
      case "enter":
        if (focus === "project") void pickProject();
        else if ((focus === "cards" && cards.selected) || (focus === "works" && works.selected)) setFocus("detail");
        break;
      case "j":
      case "down":
        if (focus === "project") break;
        if (focus === "works") followWork = null;
        (focus === "works" ? works : cards).move(1);
        break;
      case "k":
      case "up":
        if (focus === "project") break;
        if (focus === "works") followWork = null;
        (focus === "works" ? works : cards).move(-1);
        break;
      case "[":
      case "]":
        if (focus === "cards") {
          cardsP.setTab(cardsP.tab + (k === "]" ? 1 : -1));
          renderCards();
        } else if (focus === "works") {
          followWork = null;
          worksP.setTab(worksP.tab + (k === "]" ? 1 : -1));
          renderWorks();
          renderDetail();
        } else if (focus === "detail" && detailOf === "work") {
          detailP.setTab(detailP.tab + (k === "]" ? 1 : -1));
          renderDetail();
          void loadWork();
        }
        break;
      case "g":
        if (detailOf === "work") void workAction("go");
        break;
      case "x":
        if (detailOf === "work") void workAction("cancel");
        break;
      case "r":
        if (detailOf === "work") void workAction("retry");
        break;
      case "a":
        if (detailOf === "work") void attach();
        break;
      case "R":
        void regroup();
        break;
      case "s":
        void syncNow();
        break;
      case "o":
        openCard();
        break;
      case ",":
        if (project) void modals.run(() => editSettings(modals, client, project!, { alias: config.alias })).then(reload);
        break;
      case "p":
        void pickProject();
        break;
      default:
        handled = false;
    }
    if (handled) key.preventDefault();
  });
  renderer.keyInput.on("paste", (e: { bytes: Uint8Array }) => {
    modals.paste(new TextDecoder().decode(e.bytes));
  });
  cards.onMove = () => {
    if (focus === "cards") detailOf = "card";
    renderDetail();
  };
  works.onMove = () => {
    if (focus === "works") detailOf = "work";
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
  const barTimer = setInterval(renderBar, 10_000);
  // An open Log tab follows the run.
  const logTimer = setInterval(() => {
    if (detailOf === "work" && detailP.tab === 1 && !modals.open) void loadWork();
  }, 2_000);
  setFocus("cards");
  renderCards();

  void (async () => {
    try {
      projects = await client.get<Project[]>("/projects");
    } catch (err) {
      connected = false;
      note = errText(err);
      renderBar();
      return;
    }
    if (projects.length) return useProject(projects[0]!);
    // First run: onboarding, on top of the (empty) screen.
    if (!(await addProject())) o.onQuit();
  })();

  return () => {
    follow.abort();
    clearInterval(barTimer);
    clearInterval(logTimer);
    if (reloadTimer) clearTimeout(reloadTimer);
    works.destroy();
    cards.destroy();
  };
}
