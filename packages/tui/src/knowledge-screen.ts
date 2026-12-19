// The Knowledge screen (docs/KNOWLEDGE.md): what factory knows, for this project and everywhere; what waits for you;
// and the history of every change, to go back to a point of it.
//
//   [1] Project                                   │ [0] Entry
//   [2] Knowledge   Project·Global·To review·Limits│  the whole of it, and where it came from
//   [3] History     of the tab's scope            │
import {
  type AgentJob,
  type FactoryEvent,
  givenTo,
  type Job,
  type KnowledgeChange,
  type KnowledgeContent,
  type KnowledgeEntry,
  type KnowledgeList,
  type KnowledgeRestoreStep,
  type Project,
  type Settings,
  settingKeyOf,
  settingValue,
  type Work,
} from "@factory/core";
import { type ActionId, askFullKeys, Bar, dimSeg, keymap, keys, Modals, Panel, pill, plain, type Row, RowList, rowsOf, type Seg, styled, theme, tildify, timeCell, wrapSegs } from "@factory/tui-kit";
import { BoxRenderable, type KeyEvent, TextRenderable } from "@opentui/core";
import { homedir } from "node:os";
import { editText, type EntryText, entryFile, readEntryFile } from "./knowledge-edit.ts";
import type { Screen, ScreenContext } from "./shell.ts";

type Focus = "project" | "list" | "history" | "detail";
type Entry = KnowledgeList["entries"][number];
const TABS = { project: 0, global: 1, review: 2, limits: 3 } as const;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const DID: Record<KnowledgeChange["action"], string> = { add: "added", edit: "changed", archive: "archived", "bring-back": "brought back", pin: "pinned", unpin: "unpinned", restore: "restored" };
const who = (c: Pick<KnowledgeChange, "actor">) => (c.actor === "user" ? "you" : c.actor);
// The steps as the screens name them.
const STEP: Record<AgentJob, string> = { "work-creation": "Grouping", planning: "Planning", development: "Development", testing: "Testing", learn: "Learning", prune: "Pruning" };
// One grey pill per step whose agents get the entry (a tag, not a state: docs/tui-theme.md).
const stepPills = (e: KnowledgeContent & { preset?: boolean }): Seg[] => givenTo(e).flatMap((j, i) => [...(i ? [{ text: " " }] : []), ...pill(STEP[j], theme.gone)]);

export function mountKnowledge({ renderer, client, parent, session, quit: _, moved: onMoved }: ScreenContext, o: { edit?: (text: string) => string } = {}): Screen {
  // ---------- layout ----------
  const root = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", height: "100%" });
  const body = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const left = new BoxRenderable(renderer, { flexDirection: "column", width: "50%", minWidth: 40, flexShrink: 0 });
  const projectP = new Panel(renderer, { name: "Project", box: { height: 3, flexShrink: 0 } });
  const projectLine = new TextRenderable(renderer, { content: "", paddingX: 1, wrapMode: "none" });
  projectP.add(projectLine);
  const listP = new Panel(renderer, { name: "Knowledge", tabs: ["Project", "Global", "To review", "Limits"], box: { flexGrow: 2, flexBasis: 0 } });
  const list = new RowList(renderer);
  listP.add(list.node);
  listP.scrollsWith(list);
  const historyP = new Panel(renderer, { name: "History", box: { flexGrow: 1, flexBasis: 0 } });
  const history = new RowList(renderer);
  historyP.add(history.node);
  historyP.scrollsWith(history);
  for (const p of [projectP, listP, historyP]) left.add(p.node);
  const detailP = new Panel(renderer, { name: "Entry", box: { flexGrow: 1, flexBasis: 0, minWidth: 0 } });
  const details = new TextRenderable(renderer, { content: "", flexGrow: 1, paddingX: 1, wrapMode: "none" });
  detailP.add(details);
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
  let entries: Entry[] = [];
  let proposed: KnowledgeChange[] = [];
  let changes: KnowledgeChange[] = [];
  // The project's settings now, to tell whether a learned one is still in effect.
  let settings: Settings | null = null;
  let works = new Map<string, Work>();
  let pruning = false;
  let focus: Focus = "list";
  // Which list the detail shows the row of.
  let of: "list" | "history" = "list";
  let scroll = 0;
  let scrollMax = 0;
  // The detail's size its text was last wrapped for.
  let drawnAt = "";
  // The proposal whose end has been on screen: it can be approved.
  let readToEnd: string | null = null;
  let note = "";
  let connected = true;
  // Back and forward (history.ts): while `holding`, a tab's moves on its way are one step, told after it.
  let holding = 0;
  const moved = (jump = false) => {
    if (!holding) onMoved?.(jump);
  };
  const follow = new AbortController();

  // The scope the tab is about; null: global.
  const scope = () => (listP.tab === TABS.global || listP.tab === TABS.limits ? null : (project?.id ?? null));
  const scopeArg = () => scope() ?? "global";
  const scopeName = () => (scope() ? plain(project!.name) : "global");
  const entry = () => (listP.tab === TABS.review ? null : (entries.find((e) => e.id === list.selected?.id) ?? null));
  const proposal = () => (listP.tab === TABS.review ? (proposed.find((c) => c.id === list.selected?.id) ?? null) : null);
  // The settings knowledge changed for the project: not entries, so they're the newest applied change of each.
  const learnedSettings = (): KnowledgeChange[] => {
    if (listP.tab !== TABS.project || !scope()) return [];
    const newest = new Map<string, KnowledgeChange>();
    for (const c of changes) if (c.state === "applied" && c.after.kind === "setting" && (newest.get(c.entryId)?.seq ?? -1) < c.seq) newest.set(c.entryId, c);
    return [...newest.values()].sort((a, b) => b.at - a.at);
  };
  const learnedSetting = () => learnedSettings().find((c) => c.id === list.selected?.id) ?? null;
  // Whether the setting is still what the change made it; null when the settings aren't known.
  const inEffect = (c: KnowledgeChange): boolean | null => {
    const key = settingKeyOf(c.entryId);
    return settings && key ? settingValue(settings, key) === c.after.body : null;
  };
  const change = () => changes.find((c) => c.id === history.selected?.id) ?? null;

  // ---------- drawing ----------
  const renderProject = () => {
    projectLine.content = styled(project ? [{ text: plain(project.name), bold: true }, dimSeg(`  ${plain(tildify(project.repoPath, homedir()))}`)] : [dimSeg("No project yet")]);
  };

  const entryRow = (e: Entry): Row => {
    const label = [e.kind === "script" ? "script" : "", e.preset ? "preset" : e.pinned ? "pinned" : "", e.kind === "limitation" && e.seen ? `seen ${e.seen + 1}x` : "", e.archived ? "archived" : ""].filter(Boolean).join(" · ");
    return {
      id: e.id,
      time: () => timeCell("finished", Date.now() - e.updatedAt),
      title: e.title,
      label: label ? dimSeg(label) : undefined,
      pills: stepPills(e),
      mark: e.archived ? { text: "–", fg: theme.dim } : { text: "•", fg: e.preset ? theme.dim : theme.focus },
    };
  };
  const inTab = (): Entry[] => {
    const tab = listP.tab;
    const rows = entries.filter((e) => (tab === TABS.limits ? e.kind === "limitation" : e.kind !== "limitation" && e.projectId === scope() && (tab !== TABS.project || scope() !== null)));
    const rank = (e: Entry) => (e.archived ? 2 : e.preset ? 1 : 0);
    return rows.sort((a, b) => rank(a) - rank(b) || (tab === TABS.limits ? b.seen - a.seen : 0) || b.updatedAt - a.updatedAt);
  };
  const changeTitle = (c: KnowledgeChange) => (c.after.kind === "setting" ? `setting ${c.after.title}` : c.after.title);
  const settingRow = (c: KnowledgeChange): Row => {
    const now = inEffect(c);
    return {
      id: c.id,
      time: () => timeCell("finished", Date.now() - c.at),
      title: `${c.after.title} = ${c.after.body.split("\n").join(", ") || "(empty)"}`,
      label: dimSeg(now === false ? "changed since" : "setting"),
      mark: now === false ? { text: "–", fg: theme.dim } : { text: "•", fg: theme.focus },
    };
  };

  const renderLists = () => {
    listP.tabs = ["Project", "Global", proposed.length ? `To review ${proposed.length}` : "To review", "Limits"];
    list.empty =
      listP.tab === TABS.review
        ? "Nothing waits for you."
        : listP.tab === TABS.limits
          ? "No limitations found yet."
          : listP.tab === TABS.project && !project
            ? "No project yet."
            : "Nothing learned here yet. That's fine: only what helps later works is kept.";
    list.setRows(
      listP.tab === TABS.review
        ? proposed.map((c) => ({
            id: c.id,
            time: () => timeCell("finished", Date.now() - c.at),
            title: changeTitle(c),
            label: dimSeg(c.after.kind === "setting" ? "setting" : `${c.before ? "changed" : "new"} ${c.after.kind}`),
            mark: { text: "?", fg: theme.waiting },
          }))
        : [...learnedSettings().map(settingRow), ...inTab().map(entryRow)],
    );
    history.empty = "No changes yet.";
    history.setRows(
      changes.map((c) => ({
        id: c.id,
        time: () => timeCell("finished", Date.now() - c.at),
        title: `${who(c)} ${c.state === "rejected" ? "proposed" : DID[c.action]} ${changeTitle(c)}`,
        label: c.state === "rejected" ? dimSeg("turned down") : undefined,
        mark: c.state === "rejected" ? { text: "–", fg: theme.dim } : { text: "•", fg: theme.focus },
      })),
    );
    historyP.name = `History · ${scopeName()}`;
    historyP.node.requestRender();
  };

  const fact = (k: string, v: Seg[]): Seg[] => [dimSeg(k.padEnd(10)), ...v];
  const textLines = (t: string): Seg[][] => plain(t).replace(/\t/g, "    ").split("\n").map((l) => [{ text: l }]);
  const stepsText = (c: KnowledgeContent & { preset?: boolean }) => givenTo(c).map((j) => STEP[j]).join(", ") || (c.archived ? "none while archived" : "not given to agents");
  const contentLines = (c: KnowledgeContent): Seg[][] => [
    ...(c.summary ? [fact("When", [{ text: plain(c.summary) }])] : []),
    ...(c.kind === "setting" ? [] : [fact("Steps", [{ text: stepsText(c) }])]),
  ];
  const changeLines = (c: KnowledgeChange): Seg[][] => {
    const work = c.workId ? works.get(c.workId) : undefined;
    const title = !!c.before && c.before.title !== c.after.title;
    const text = !c.before || c.before.body !== c.after.body;
    return [
      [{ text: plain(changeTitle(c)), bold: true }],
      [],
      fact("Change", [{ text: c.state === "proposed" ? `${who(c)} proposes ${c.before ? "to change it" : "to add it"}` : c.state === "rejected" ? `proposed by ${who(c)}, turned down` : `${DID[c.action]} by ${who(c)}` }]),
      fact("At", [{ text: new Date(c.at).toLocaleString() }]),
      ...(c.workId ? [fact("From", [{ text: work ? plain(`WO-${work.number} ${work.title}`) : "a work" }])] : []),
      ...(c.reason ? [fact("Why", [{ text: plain(c.reason) }])] : []),
      ...(c.after.kind === "setting" && c.state === "applied" && inEffect(c) !== null
        ? [fact("Now", [inEffect(c) ? { text: "in effect" } : dimSeg("changed since: it has another value")])]
        : []),
      ...contentLines(c.after),
      ...(title ? [fact("Was", [{ text: plain(c.before!.title) }])] : []),
      ...(c.state === "proposed" && c.after.kind !== "context"
        ? [[], [{ text: c.after.kind === "script" ? "Once approved, agents can run this on your machine." : "Once approved, factory uses this on your machine, outside Claude's sandbox.", fg: theme.waiting }] as Seg[]]
        : []),
      ...(c.before && text ? [[], [dimSeg("Before")], ...(c.before.body ? textLines(c.before.body) : [[dimSeg("(empty)")]])] : []),
      [],
      [dimSeg(c.before && text ? "After" : "Text")],
      ...(c.after.body ? textLines(c.after.body) : [[dimSeg("(empty)")]]),
    ];
  };
  const entryLines = (e: Entry): Seg[][] => {
    const u = e.usage;
    return [
      [{ text: plain(e.title), bold: true }],
      [],
      fact("Kind", [{ text: [e.kind, e.projectId ? "project" : "global", e.preset ? "preset" : e.pinned ? "pinned" : "", e.archived ? "archived" : ""].filter(Boolean).join(" · ") }]),
      ...contentLines(e),
      ...(e.preset || e.kind === "limitation" ? [] : [fact("Used", [{ text: `given to ${count(u.given, "run")}${e.kind === "script" ? `, called by ${u.called}` : ""}` }])]),
      ...(e.seen ? [fact("Seen", [{ text: `again in ${count(e.seen, "work")}` }])] : []),
      ...(e.preset ? [[], [dimSeg("Part of factory itself: change it in its repo.")] as Seg[]] : [fact("Made", [{ text: `${new Date(e.createdAt).toLocaleString()} by ${e.createdBy === "user" ? "you" : e.createdBy}` }])]),
      [],
      ...textLines(e.body),
    ];
  };

  const renderDetail = () => {
    const c = of === "history" ? change() : (proposal() ?? learnedSetting());
    const e = of === "list" ? entry() : null;
    detailP.name = c ? "Change" : "Entry";
    const lines = c ? changeLines(c) : e ? entryLines(e) : [[dimSeg("Nothing selected.")]];
    const w = Math.max(10, (details.width || 60) - 2);
    const rows = lines.flatMap((l) => (l.length ? wrapSegs(l, w) : [l]));
    const height = details.height || 0;
    scrollMax = Math.max(0, rows.length - Math.max(1, height));
    scroll = Math.max(0, Math.min(scroll, scrollMax));
    details.content = styled(...rows.slice(scroll, scroll + Math.max(1, height)));
    detailP.footer = scrollMax ? `${scroll + 1}–${Math.min(rows.length, scroll + height)} of ${rows.length}` : "";
    if (height && of === "list" && c && scroll >= scrollMax) readToEnd = c.id;
    detailP.node.requestRender();
  };
  // Its size is known only once it's laid out, and changes with the terminal. On the box: a text has no such hook.
  body.renderAfter = () => {
    const size = `${details.width}x${details.height}`;
    if (size === drawnAt) return;
    drawnAt = size;
    queueMicrotask(() => !root.isDestroyed && renderDetail());
  };

  const renderBar = () => {
    const H = (id: ActionId) => keymap.hint(id);
    const e = entry();
    const k: [string, string][] =
      focus === "project"
        ? [["enter", "switch project"]]
        : focus === "detail"
          ? [[H("knowledge.left"), "back"], [keymap.pair("move.down", "move.up"), "scroll"]]
          : focus === "history"
            ? [[keymap.pair("move.down", "move.up"), "move"], [H("knowledge.restore"), "back to here"]]
            : [
                [keymap.pair("move.down", "move.up"), "move"],
                [keymap.pair("knowledge.tab-prev", "knowledge.tab-next"), "tab"],
                ...((proposal()
                  ? [[H("knowledge.approve"), "approve"], [H("knowledge.archive"), "turn down"]]
                  : [
                      [H("knowledge.new"), "new"],
                      ...(e && !e.preset ? (e.archived ? [[H("knowledge.bring-back"), "bring back"]] : [[H("knowledge.edit"), "edit"], [H("knowledge.archive"), "archive"], [H("knowledge.pin"), e.pinned ? "unpin" : "pin"]]) : []),
                    ]) as [string, string][]),
                [H("knowledge.prune"), "prune"],
              ];
    if (focus === "detail" && proposal() && of === "list") k.push([H("knowledge.approve"), "approve"], [H("knowledge.archive"), "turn down"]);
    k.push([H("app.screens"), "screens"], [H("app.quit"), "quit"]);
    const state = [...(project ? [plain(project.name)] : []), ...(proposed.length ? [`${proposed.length} to review`] : []), ...(pruning ? ["pruning"] : []), ...(note ? [plain(note)] : [])];
    bar.set({ error: connected ? undefined : "daemon not connected", keys: keys([H("app.search"), "search"], [H("app.help"), "keys"], ...k), state });
  };
  const say = (text: string) => {
    note = text;
    renderBar();
  };
  const renderAll = () => {
    renderProject();
    renderLists();
    renderDetail();
    renderBar();
  };
  const setFocus = (f: Focus) => {
    focus = f;
    if (f === "list" || f === "history") {
      if (of !== f) scroll = 0;
      of = f;
    }
    projectP.focused = f === "project";
    listP.focused = list.focused = f === "list";
    historyP.focused = history.focused = f === "history";
    detailP.focused = f === "detail";
    renderDetail();
    renderBar();
    moved(true);
  };
  for (const [l, name] of [[list, "list"], [history, "history"]] as const) {
    l.onMove = () => {
      if (of === name) scroll = 0;
      renderDetail();
      renderBar();
      moved();
    };
  }

  // ---------- data ----------
  let asked = 0;
  const reload = async () => {
    const mine = ++asked;
    try {
      const id = project?.id;
      const [known, log, workList, jobs, now] = await Promise.all([
        client.get<KnowledgeList>(`/knowledge${id ? `?project=${id}` : ""}`),
        client.get<KnowledgeChange[]>(`/knowledge/changes?scope=${scopeArg()}&limit=500`),
        id ? client.get<Work[]>(`/projects/${id}/works`) : [],
        id ? client.get<Job[]>(`/projects/${id}/jobs?limit=50`) : [],
        id ? client.get<Settings>(`/projects/${id}/settings`).catch(() => null) : null,
      ]);
      // A newer one (another tab or project) is on its way.
      if (mine !== asked) return;
      ({ entries, proposed } = known);
      changes = log.filter((c) => c.state === "applied" || c.state === "rejected");
      works = new Map(workList.map((w) => [w.id, w]));
      settings = now && typeof now === "object" && "agent" in now ? now : null;
      pruning = jobs.some((j) => j.type === "prune" && (j.state === "queued" || j.state === "leased" || j.state === "waiting"));
      connected = true;
    } catch (err) {
      note = errText(err);
    }
    renderAll();
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const reloadSoon = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void reload(), 250);
  };
  const setTab = async (i: number) => {
    holding++;
    try {
      listP.setTab(i);
      scroll = 0;
      // The other scope's history isn't shown under this one's name meanwhile.
      changes = [];
      setFocus("list");
      renderAll();
      await reload();
    } finally {
      holding--;
    }
    moved(true);
  };
  // Sends a change, then shows what's there now.
  const send = async (done: string, request: () => Promise<unknown>): Promise<boolean> => {
    let ok = true;
    try {
      await request();
      note = done;
    } catch (err) {
      ok = false;
      note = errText(err);
    }
    await reload();
    return ok;
  };

  // ---------- actions ----------
  const pickProject = async () => {
    if (!projects.length) return;
    const picked = await modals.pick("Projects", projects.map((p) => ({ label: p.name, hint: p.repoPath, value: p, current: p.id === project?.id })));
    if (!picked) return;
    project = picked;
    session.projectId = picked.id;
    await reload();
  };

  // The terminal is the editor's while it's open.
  const openEditor = async (text: string) => {
    if (o.edit) return o.edit(text);
    await renderer.suspend();
    try {
      return editText(text);
    } finally {
      await renderer.resume();
      askFullKeys(renderer);
    }
  };
  // Opens the editor until `save` takes the text; a problem is shown with what was typed kept.
  const write = async (start: EntryText, save: (e: EntryText) => Promise<unknown>, done: string) => {
    let text = entryFile(start);
    for (;;) {
      const before = text;
      let problem: string;
      try {
        text = await openEditor(text);
        problem = "";
      } catch (err) {
        problem = errText(err);
      }
      if (!problem) {
        if (text === before) return say("nothing changed");
        const got = readEntryFile(text);
        if (typeof got === "string") problem = got;
        else {
          try {
            await save(got);
            say(done);
            return await reload();
          } catch (err) {
            problem = errText(err);
          }
        }
      }
      if (!(await modals.confirm("Not saved", [[{ text: plain(problem), fg: theme.failure }]], "Edit it again", "Throw it away"))) return;
    }
  };
  const add = async () => {
    const where = scope();
    const limit = listP.tab === TABS.limits;
    const kind = limit
      ? "limitation"
      : await modals.pick(`New for ${where ? project!.name : "every project"}`, [
          { label: "Context", hint: "told to agents", value: "context" as const },
          { label: "Script", hint: "agents can run it", value: "script" as const },
        ], { filter: false });
    if (!kind) return;
    await write({ title: "", summary: "", body: kind === "script" ? "#!/bin/sh\nset -e\n" : "", jobs: [] }, (e) => client.post("/knowledge", { scope: where ?? "global", kind, ...e }), "added, and pinned");
  };
  const edit = async () => {
    const e = entry();
    if (!e) return;
    if (e.preset) return say("a preset is changed in factory's repo");
    await write(e, (t) => client.patch(`/knowledge/${e.id}`, t), "saved");
  };
  const patch = async (e: KnowledgeEntry | null, change: Partial<KnowledgeContent>, done: string) => {
    if (!e) return;
    if (e.preset) return say("a preset is changed in factory's repo");
    await send(done, () => client.patch(`/knowledge/${e.id}`, change));
  };
  const approve = async () => {
    const c = proposal();
    if (!c) return;
    if (readToEnd !== c.id) {
      of = "list";
      setFocus("detail");
      return say("read it to the end first, then approve");
    }
    const what: Seg[][] =
      c.after.kind === "script"
        ? [[{ text: "Agents can then run this script on your machine." }]]
        : c.after.kind === "setting"
          ? [[{ text: "Works use it from their next worktree or test run on. It runs outside Claude's sandbox." }]]
          : [[{ text: "Agents get it from their next run on." }]];
    if (await modals.confirm(`Approve “${plain(changeTitle(c))}”?`, what, "Approve", "Not now", { safe: true })) await send("approved", () => client.post(`/knowledge/changes/${c.id}/approve`));
  };
  const reject = async (c: KnowledgeChange) => {
    if (await modals.confirm(`Turn down “${plain(changeTitle(c))}”?`, [[{ text: "It won't be proposed again." }]], "Turn it down", "Keep it")) await send("turned down", () => client.post(`/knowledge/changes/${c.id}/reject`));
  };
  const restore = async () => {
    const c = change();
    if (focus !== "history" || !c) return say(`pick a point in the history first (${keymap.say("knowledge.history")})`);
    const at = { scope: scopeArg(), seq: c.seq };
    let steps: KnowledgeRestoreStep[];
    try {
      steps = await client.post<KnowledgeRestoreStep[]>("/knowledge/restore/plan", at);
    } catch (err) {
      return say(errText(err));
    }
    if (!steps.length) return say("it's as it was then already");
    const line = (s: KnowledgeRestoreStep): Seg[] => [
      dimSeg(`  ${(s.to.archived && !s.from.archived ? "archive" : s.from.archived && !s.to.archived ? "bring back" : "change back").padEnd(12)}`),
      { text: plain(s.to.kind === "setting" ? `setting ${s.to.title} = ${s.to.body.split("\n").join(", ") || "(empty)"}` : s.to.title) },
    ];
    const lines = [[{ text: `Puts the ${scopeName()} knowledge back as it was right after this change.` }], [], ...steps.slice(0, 12).map(line), ...(steps.length > 12 ? [[dimSeg(`  and ${steps.length - 12} more`)]] : []), [], [dimSeg("It's a change like any other: you can go back from it too.")]];
    if (await modals.confirm("Back to here?", lines, "Restore", "Not now", { safe: true })) await send(`restored: ${count(steps.length, "change")}`, () => client.post("/knowledge/restore", at));
  };
  const prune = async () => {
    const open = entries.filter((e) => e.projectId === scope() && !e.preset && !e.pinned && !e.archived).length;
    if (!open) return say(`nothing to prune in ${scopeName()}`);
    const body: Seg[][] = [[{ text: `Claude goes through up to 40 of its ${count(open, "unpinned entry").replace("entrys", "entries")} and archives` }], [{ text: "or merges what's redundant. One run, when nothing else is queued." }]];
    if (await modals.confirm(`Prune the ${scopeName()} knowledge?`, body, "Prune", "Not now")) await send("prune queued", () => client.post("/knowledge/prune", { scope: scopeArg() }));
  };

  // ---------- keys ----------
  const scrollBy = (d: number) => {
    scroll += d;
    renderDetail();
  };
  const flow = (f: () => Promise<void>) => void (modals.open || modals.run(f));
  const act = (id: ActionId) => {
    const rows = rowsOf(id);
    if (rows !== null) return focus === "detail" ? scrollBy(rows) : focus === "project" ? undefined : (focus === "history" ? history : list).move(rows);
    switch (id) {
      case "knowledge.project":
        return setFocus("project");
      case "knowledge.list":
        return setFocus("list");
      case "knowledge.history":
        return setFocus("history");
      case "knowledge.detail":
        return setFocus("detail");
      case "knowledge.left":
        return setFocus(of);
      case "knowledge.tab-prev":
        return void setTab(listP.tab - 1);
      case "knowledge.tab-next":
        return void setTab(listP.tab + 1);
      case "knowledge.detail-down":
        return scrollBy(1);
      case "knowledge.detail-up":
        return scrollBy(-1);
      case "knowledge.new":
        return flow(add);
      case "knowledge.edit":
        return flow(edit);
      case "knowledge.approve":
        return flow(approve);
      case "knowledge.archive": {
        const c = proposal();
        return flow(() => (c ? reject(c) : patch(entry(), { archived: true }, "archived")));
      }
      case "knowledge.bring-back":
        return flow(() => patch(entry(), { archived: false }, "brought back"));
      case "knowledge.pin":
        return flow(() => patch(entry(), { pinned: !entry()?.pinned }, entry()?.pinned ? "unpinned: prune may touch it" : "pinned"));
      case "knowledge.restore":
        return flow(restore);
      case "knowledge.prune":
        return flow(prune);
      case "knowledge.projects":
        return flow(pickProject);
    }
  };
  const onKey = (key: KeyEvent) => {
    if (modals.key(key)) return;
    if (key.name === "tab") setFocus(focus === "detail" ? of : "detail");
    else if (key.name === "return" || key.name === "enter") {
      if (focus === "project") flow(pickProject);
      else setFocus("detail");
    }
  };

  // ---------- start ----------
  client.follow({
    signal: follow.signal,
    onEvent: (e: FactoryEvent) => {
      if ((e.kind.startsWith("knowledge.") || (e.kind.startsWith("job.") && e.projectId === project?.id)) && !modals.open) reloadSoon();
    },
    onConnection: (up) => {
      if (up === connected) return;
      connected = up;
      renderBar();
      if (up) reloadSoon();
    },
  });
  const renderKeys = () => {
    projectP.key = keymap.hint("knowledge.project") || undefined;
    listP.key = keymap.hint("knowledge.list") || undefined;
    historyP.key = keymap.hint("knowledge.history") || undefined;
    detailP.key = keymap.hint("knowledge.detail") || undefined;
    renderAll();
  };
  const offKeys = keymap.onChange(renderKeys);
  setFocus("list");
  renderKeys();
  const load = async () => {
    try {
      projects = await client.get<Project[]>("/projects");
    } catch (err) {
      connected = false;
      return say(errText(err));
    }
    project = projects.find((p) => p.id === session.projectId) ?? projects[0] ?? null;
    session.projectId = project?.id ?? null;
    await reload();
  };
  let loaded = load();

  return {
    mode: "knowledge",
    fixed: [
      { keys: ["enter"], name: "Open, or switch project" },
      { keys: ["tab"], name: "Into the detail panel and back" },
    ],
    act,
    key: onKey,
    paste: (text) => void modals.paste(text),
    busy: () => modals.open,
    shown: () => {
      loaded = load();
    },
    // The tab and the row the detail shows (of the list or its history), or the project panel.
    place: () => {
      const row = (of === "list" ? list : history).selected?.id;
      const on = focus === "project" ? "project" : `${listP.tab}:${of}:${row ?? ""}`;
      const state = { project: project?.id ?? null, focus, of, tab: listP.tab, list: list.selected?.id, history: history.selected?.id, scroll };
      return { key: `${project?.id ?? ""}|${on}`, state, blank: focus !== "project" && !row };
    },
    restore: async (raw) => {
      const s = raw as { project: string | null; focus: Focus; of: "list" | "history"; tab: number; list?: string; history?: string; scroll: number } | null;
      await loaded;
      if (!s) return;
      if (s.project !== (project?.id ?? null) && s.project) {
        session.projectId = s.project;
        loaded = load();
        await loaded;
      }
      if (listP.tab !== s.tab) await setTab(s.tab);
      if (s.list) list.select(s.list);
      if (s.history) history.select(s.history);
      setFocus(s.of);
      if (s.focus !== s.of) setFocus(s.focus);
      scroll = s.scroll;
      renderDetail();
    },
    say,
    open: async (t) => {
      await loaded;
      // A change waiting for approval (what ! goes to): To review, on it.
      if (proposed.some((c) => c.id === t.id)) {
        holding++;
        try {
          await setTab(TABS.review);
          list.select(t.id);
          setFocus("list");
        } finally {
          holding--;
        }
        return moved(true);
      }
      const e = entries.find((x) => x.id === t.id);
      if (!e) return say("that entry isn't in the list");
      holding++;
      try {
        await setTab(e.kind === "limitation" ? TABS.limits : e.projectId ? TABS.project : TABS.global);
        list.select(e.id);
        setFocus("list");
      } finally {
        holding--;
      }
      moved(true);
    },
    unmount: () => {
      follow.abort();
      offKeys();
      if (timer) clearTimeout(timer);
      list.destroy();
      history.destroy();
    },
  };
}
