// Search (ctrl+p): everything there is to go to or run, in one list. The current project's cards (their descriptions
// too), works, jobs and snapshots; the projects, the screens, and the commands.
import type { Card, DaemonClient, Job, KnowledgeList, Project, SnapshotTag, Work } from "@factory/core";
import { dimSeg, fuzzy, keymap, marked, Modals, type PaletteRow, pill, plain, queryWords, type Seg, shortDuration, theme, tildify, wordHits } from "@factory/tui-kit";
import { homedir } from "node:os";
import { jobTitle } from "./jobs.ts";
import type { Command, ScreenDef, ScreenId, Session, Target } from "./shell.ts";

export type Kind = "card" | "work" | "job" | "project" | "screen" | "command" | "snapshot" | "knowledge";
/** The filters, in order. */
export const FILTERS: { name: string; kind: Kind | null }[] = [
  { name: "All", kind: null },
  { name: "Cards", kind: "card" },
  { name: "Works", kind: "work" },
  { name: "Jobs", kind: "job" },
  { name: "Projects", kind: "project" },
  { name: "Screens", kind: "screen" },
  { name: "Commands", kind: "command" },
  { name: "Snapshots", kind: "snapshot" },
  { name: "Knowledge", kind: "knowledge" },
];

export type Action = { open: Target } | { run: Command } | { project: string } | { screen: ScreenId } | { quit: true };
export type Entry = {
  id: string;
  kind: Kind;
  title: string;
  /** After the kind, such as a card's status. */
  state?: string;
  /** When it last changed. */
  at?: number;
  /** Longer text, searched too and shown in the box under the list: a card's description, a work's summary. */
  text?: string;
  /** A line above the text in that box. */
  meta?: Seg[];
  /** For ctrl+o: the card in ClickUp, the work's PR. */
  url?: string;
  /** For one work: listed once you search or filter, not among the commands at first. */
  ofWork?: boolean;
  action: Action;
};

export type PaletteData = {
  projects: Project[];
  projectId: string | null;
  cards: Card[];
  descriptions: Record<string, string>;
  works: Work[];
  jobs: Job[];
  snapshots: SnapshotTag[];
  knowledge: KnowledgeList;
  screens: Pick<ScreenDef, "id" | "name">[];
};

/** Everything that can be found. */
export function entries(d: PaletteData): Entry[] {
  const out: Entry[] = [];
  const number = new Map(d.works.map((w) => [w.id, w.number]));
  for (const c of d.cards) {
    out.push({
      id: `card:${c.id}`,
      kind: "card",
      title: c.customId ? `${c.customId} ${c.name}` : c.name,
      state: c.status,
      at: c.dateUpdated,
      text: d.descriptions[c.id],
      meta: [...pill(plain(c.status), theme.gone), dimSeg(c.workNumber ? `  WO-${c.workNumber}` : "  in no work")],
      url: c.url,
      action: { open: { kind: "card", id: c.id } },
    });
  }
  for (const w of d.works) {
    out.push({
      id: `work:${w.id}`,
      kind: "work",
      title: `WO-${w.number} ${w.title}`,
      state: w.status,
      at: w.updatedAt,
      text: w.summary,
      meta: [dimSeg(`${w.cards.length} card${w.cards.length === 1 ? "" : "s"}${w.branch ? ` · ${plain(w.branch)}` : ""}${w.prUrl ? " · has a PR" : ""}`)],
      url: w.prUrl ?? undefined,
      action: { open: { kind: "work", id: w.id } },
    });
  }
  for (const j of d.jobs) {
    out.push({
      id: `job:${j.id}`,
      kind: "job",
      title: jobTitle(j, j.workId ? number.get(j.workId) : undefined),
      state: j.state === "leased" ? "running" : j.state,
      at: j.updatedAt,
      text: j.lastError ?? undefined,
      meta: [dimSeg(`attempt ${j.attempts} of ${j.maxAttempts}`)],
      action: { open: { kind: "job", id: j.id } },
    });
  }
  for (const s of d.screens) out.push({ id: `screen:${s.id}`, kind: "screen", title: s.name, meta: [dimSeg("Goes to this screen.")], action: { screen: s.id } });
  for (const p of d.projects) {
    const here = p.id === d.projectId;
    out.push({
      id: `project:${p.id}`,
      kind: "project",
      title: p.name,
      state: here ? "current" : undefined,
      meta: [{ text: plain(tildify(p.repoPath, homedir())) }, dimSeg(here ? "  the one you're on" : "  switches to it")],
      action: { project: p.id },
    });
  }
  const command = (title: string, says: string, action: Action, ofWork = false) => out.push({ id: `command:${title}`, kind: "command", title, meta: [{ text: says }], ofWork, action });
  if (d.projectId) {
    command("Sync now", "Reads the project's cards from ClickUp.", { run: { name: "sync" } });
    command("Regroup cards", "Groups the waiting cards into works again.", { run: { name: "regroup" } });
    command("New snapshot", "Tags where ClickUp is now, to restore to later.", { run: { name: "new-snapshot" } });
    command("Settings", "The project's settings.", { run: { name: "settings" } });
  }
  command("Add a project", "Sets up another repo and its ClickUp folder.", { run: { name: "add-project" } });
  command("Quit", "Closes the TUI. The daemon keeps running.", { quit: true });
  // The same works as the keys act on.
  for (const w of d.works) {
    const one = (name: Command["name"], title: string, says: string) => command(`${title} WO-${w.number} · ${w.title}`, says, { run: { name, work: w.id } }, true);
    if (w.status === "pending") one("go", "Go on", "Starts the work. Asks first.");
    if (w.status === "active") one("attach", "Attach to", "Opens the running stage's Claude session.");
    if (w.status === "waiting") one("retry", "Retry", "Tries the failed stage again.");
    if (w.status === "waiting") one("replan", "Plan again", "Every stage again, with a new plan. Asks for a note first.");
    if (w.status !== "delivered" && w.status !== "cancelled") one("cancel", "Cancel", "Stops the work. Asks first.");
  }
  for (const s of d.snapshots) {
    out.push({
      id: `snapshot:${s.id}`,
      kind: "snapshot",
      title: s.name,
      state: s.auto ? "automatic" : undefined,
      at: s.createdAt,
      meta: [dimSeg(`Made ${new Date(s.createdAt).toLocaleString()}. Goes to its row, where ${keymap.say("snapshots.restore")} restores it.`)],
      action: { open: { kind: "snapshot", id: s.id } },
    });
  }
  for (const e of d.knowledge.entries) {
    out.push({
      id: `knowledge:${e.id}`,
      kind: "knowledge",
      title: e.title,
      state: e.archived ? "archived" : e.preset ? "preset" : e.kind,
      at: e.updatedAt,
      text: e.body,
      meta: [dimSeg(`${e.projectId ? "this project" : "every project"}${e.summary ? ` · ${plain(e.summary)}` : ""}`)],
      action: { open: { kind: "knowledge", id: e.id } },
    });
  }
  return out;
}

export type Found = Entry & { hits: number[] };

/** The entries of a kind (null: all) that match, best first. A title matches fuzzily. A text only by whole words or
 * pieces of them, after every title: letters in order are in nearly any long text. */
export function find(all: Entry[], query: string, kind: Kind | null): Found[] {
  const words = queryWords(query);
  const list = kind ? all.filter((e) => e.kind === kind) : all;
  const newest = (a: Entry, b: Entry) => (b.at ?? 0) - (a.at ?? 0);
  if (!words.length) {
    const plainList = list.filter((e) => kind || (!e.ofWork && e.kind !== "snapshot" && e.kind !== "knowledge")).map((e) => ({ ...e, hits: [] }));
    if (kind) return plainList.sort(newest);
    // At first: the latest two of each, then where to go and what to run.
    const recent = (["card", "work", "job"] as const).flatMap((k) => plainList.filter((e) => e.kind === k).sort(newest).slice(0, 2)).sort(newest);
    return [...recent, ...plainList.filter((e) => e.at === undefined)];
  }
  const found: { e: Found; score: number }[] = [];
  for (const e of list) {
    const hit = fuzzy(query, e.title);
    if (hit) found.push({ e: { ...e, hits: hit.at }, score: hit.score });
    else if (e.text) {
      const both = `${e.title}\n${e.text}`.toLowerCase();
      if (words.every((w) => both.includes(w))) found.push({ e: { ...e, hits: wordHits(words, e.title) }, score: 0 });
    }
  }
  return found.sort((a, b) => b.score - a.score || newest(a.e, b.e) || a.e.title.length - b.e.title.length).map((f) => f.e);
}

/** The whole text in lines (at most one blank row between two), with the matches marked. */
export function described(text: string, query: string): Seg[][] {
  const words = queryWords(query);
  return plain(text)
    .replace(/\t/g, "  ")
    .trim()
    .replace(/\n\s*\n/g, "\n\n")
    .split("\n")
    .map((l) => marked(l, wordHits(words, l)));
}

const row = (e: Found, query: string): PaletteRow & { entry: Entry } => ({
  id: e.id,
  entry: e,
  title: e.title,
  at: e.hits,
  label: e.state ? `${e.kind} · ${e.state}` : e.kind,
  time: e.at === undefined ? undefined : shortDuration(Date.now() - e.at),
  detail: {
    title: e.title,
    rows: [...(e.meta ? [e.meta] : []), ...(e.text?.trim() ? described(e.text, query) : e.kind === "card" ? [[dimSeg("No description.")]] : [])],
  },
});

/** In the browser. Only web addresses: they come from ClickUp and GitHub. */
function browse(url: string | undefined) {
  if (url && /^https?:\/\//.test(url)) Bun.spawn(["open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

export type PaletteActions = {
  screens: Pick<ScreenDef, "id" | "name">[];
  go: (id: ScreenId) => void;
  open: (t: Target) => void;
  run: (c: Command) => void;
  project: (id: string) => void;
  quit: () => void;
};

/** Opens at once with the screens and commands; the rest come in as the daemon answers. */
export async function openPalette(modals: Modals, client: DaemonClient, session: Session, o: PaletteActions): Promise<void> {
  const data: PaletteData = { projects: [], projectId: session.projectId, cards: [], descriptions: {}, works: [], jobs: [], snapshots: [], knowledge: { entries: [], proposed: [] }, screens: o.screens };
  let all = entries(data);
  let loading = true;
  let error = "";
  const source = {
    filters: FILTERS.map((f) => f.name),
    search: (query: string, filter: number) => find(all, query, FILTERS[filter]!.kind).map((e) => row(e, query)),
    note: () => (error ? { text: plain(error), fg: theme.failure } : loading ? dimSeg("loading…") : null),
  };
  const palette = modals.palette("Search", source, {
    placeholder: "cards, works, jobs, commands…",
    browse: (r) => browse(r.entry.url),
  });
  const load = async <K extends "projects" | "cards" | "descriptions" | "works" | "jobs" | "snapshots" | "knowledge">(key: K, path: string) => {
    try {
      data[key] = await client.get<PaletteData[K]>(path);
    } catch (err) {
      error = `${key}: ${err instanceof Error ? err.message : String(err)}`;
    }
    all = entries(data);
    palette.refresh();
  };
  void (async () => {
    await load("projects", "/projects");
    // Opened before a screen has chosen one: the first, as they do.
    data.projectId ??= data.projects[0]?.id ?? null;
    const p = data.projectId ? `/projects/${data.projectId}` : null;
    if (p)
      await Promise.all([load("cards", `${p}/cards`), load("descriptions", `${p}/cards/descriptions`), load("works", `${p}/works`), load("jobs", `${p}/jobs?limit=50`), load("snapshots", `${p}/snapshots`), load("knowledge", `/knowledge?project=${data.projectId}`)]);
    loading = false;
    palette.refresh();
  })();

  const action = (await palette.picked)?.entry.action;
  if (!action) return;
  if ("open" in action) o.open(action.open);
  else if ("run" in action) o.run(action.run);
  else if ("project" in action) o.project(action.project);
  else if ("screen" in action) o.go(action.screen);
  else o.quit();
}
