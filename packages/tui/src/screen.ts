// The main screen (plan "TUI → Main screen"), in the look of docs/tui-theme.md:
//
//   [1] Works            │ [0] Card            Overview
//   [2] Cards  Ready · All│  pill · title · meta
//                        │  ├────────────┤
//                        │  details
//   keys                                  [ project · synced 2m ago ]
//
// Works arrive in M4; for now the Cards panel is live: it reloads on the daemon's events (SSE).
import {
  type Card,
  type DaemonClient,
  type FactoryEvent,
  type MachineConfig,
  type Project,
  type Settings,
  STEPS,
  type Step,
  type SyncResult,
  type SyncState,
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
  timeCell,
} from "@factory/tui-kit";
import { BoxRenderable, type CliRenderer, type KeyEvent, TextRenderable } from "@opentui/core";
import { onboard } from "./onboarding.ts";
import { editSettings } from "./settings-page.ts";

type Focus = "works" | "cards" | "detail";

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const ago = (ms: number) => `${shortDuration(Date.now() - ms)} ago`;
// Events that change what the Cards panel shows.
const RELOAD_ON = new Set(["card.upserted", "sync.finished", "sync.failed", "settings.changed", "project.created"]);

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
  const worksP = new Panel(renderer, { name: "Works", key: "1", box: { flexGrow: 1 } });
  const works = new RowList(renderer);
  works.empty = "No works yet. Grouping ready-for-ai cards into works comes in M4.";
  worksP.add(works.node);
  worksP.scrollsWith(works);
  const cardsP = new Panel(renderer, { name: "Cards", key: "2", tabs: ["Ready for AI", "All"], box: { flexGrow: 3 } });
  const cards = new RowList(renderer);
  cardsP.add(cards.node);
  cardsP.scrollsWith(cards);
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
  let sync: SyncState | null = null;
  let connected = true;
  let syncing = false;
  let note = "";
  let focus: Focus = "cards";
  let lastLeft: Exclude<Focus, "detail"> = "cards";
  const follow = new AbortController();

  const shownCards = () => {
    const ready = settings?.statuses["ready for ai"]?.toLowerCase();
    const list = allCards.filter((c) => !c.goneAt);
    return cardsP.tab === 0 ? list.filter((c) => c.status.toLowerCase() === ready) : list;
  };

  // ---------- drawing ----------
  const renderCards = () => {
    const list = shownCards().sort((a, b) => b.dateUpdated - a.dateUpdated);
    cards.empty = !project
      ? "No project yet."
      : cardsP.tab === 0
        ? `No cards in “${settings?.statuses["ready for ai"] ?? "ready for ai"}”. ] shows all.`
        : sync?.lastFinishedAt
          ? "The folder has no cards."
          : "The first sync is running…";
    cards.setRows(
      list.map((c) => ({
        id: c.id,
        time: () => timeCell("finished", Date.now() - c.dateUpdated),
        title: c.customId ? `${c.customId} ${c.name}` : c.name,
        label: cardsP.tab === 1 ? { text: c.status } : undefined,
        mark: cardMark(stepOf(settings, c.status)),
      })),
    );
    cardsP.footer = list.length ? `${list.length} card${list.length === 1 ? "" : "s"}` : "";
    renderDetail();
  };

  const renderDetail = () => {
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
      [],
      [dimSeg("o opens it in the browser.")],
    );
  };

  const renderBar = () => {
    const k: [string, string][] =
      focus === "detail" ? [["h", "back"], ["o", "open"]] : [["j/k", "move"], ["[/]", "tab"], ["enter", "details"], ["o", "open"]];
    k.push(["s", "sync"], [",", "settings"], ["p", "projects"], ["q", "quit"]);
    const state: string[] = [];
    if (project) state.push(project.name);
    if (syncing) state.push("syncing…");
    else if (sync?.lastFinishedAt) state.push(`synced ${ago(sync.lastFinishedAt)}`);
    if (note) state.push(note);
    const error = !connected
      ? `daemon not connected (${client.url}): ${config.alias} start`
      : sync?.lastError
        ? `sync failed: ${sync.lastError}`
        : undefined;
    bar.set({ error: error ? plain(error) : undefined, keys: keys(...k), state });
  };

  const setFocus = (f: Focus) => {
    focus = f;
    if (f !== "detail") lastLeft = f;
    worksP.focused = f === "works";
    cardsP.focused = f === "cards";
    detailP.focused = f === "detail";
    works.focused = f === "works";
    cards.focused = f === "cards";
    worksP.node.flexGrow = f === "works" ? 3 : 1;
    cardsP.node.flexGrow = f === "works" ? 1 : 3;
    renderBar();
  };

  // ---------- data ----------
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  const reload = async () => {
    if (!project) return renderCards();
    try {
      const id = project.id;
      [settings, allCards, sync] = await Promise.all([
        client.get<Settings>(`/projects/${id}/settings`),
        client.get<Card[]>(`/projects/${id}/cards`),
        client.get<SyncState>(`/projects/${id}/sync`),
      ]);
      connected = true;
    } catch (err) {
      note = errText(err);
    }
    renderCards();
    renderBar();
  };
  const reloadSoon = () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void reload(), 250);
  };

  const useProject = async (p: Project | null) => {
    project = p;
    settings = null;
    allCards = [];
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

  const openCard = () => {
    const card = allCards.find((c) => c.id === cards.selected?.id);
    if (!card) return;
    try {
      Bun.spawn(["open", card.url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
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
        setFocus("works");
        break;
      case "2":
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
        if (focus === "cards" && cards.selected) setFocus("detail");
        break;
      case "j":
      case "down":
        (focus === "works" ? works : cards).move(1);
        break;
      case "k":
      case "up":
        (focus === "works" ? works : cards).move(-1);
        break;
      case "[":
      case "]":
        if (focus === "cards") {
          cardsP.setTab(cardsP.tab + (k === "]" ? 1 : -1));
          renderCards();
        }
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
  cards.onMove = () => renderDetail();

  // ---------- start ----------
  client.follow({
    signal: follow.signal,
    onEvent: (e: FactoryEvent) => {
      if (RELOAD_ON.has(e.kind) && (!project || e.projectId === project.id)) reloadSoon();
    },
    onConnection: (up) => {
      if (up === connected) return;
      connected = up;
      renderBar();
      if (up) reloadSoon();
    },
  });
  const barTimer = setInterval(renderBar, 10_000);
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
    if (reloadTimer) clearTimeout(reloadTimer);
    works.destroy();
    cards.destroy();
  };
}
