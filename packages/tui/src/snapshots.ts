// The Snapshots screen (`<alias> snapshot` opens on it): what factory changed on ClickUp (footprints), newest first, with snapshots as tags on them, like
// `git log --decorate`. Restoring a snapshot undoes the footprints above it, after a preview of the final diff and a
// question for each change someone else has made since.
//
//   [1] Project            │ [0] Footprint
//   [2] Footprints         │  what it changed, in full
//   keys                                  [ project · 12 footprints · 3 snapshots ]
import {
  type Card,
  type FactoryEvent,
  type Footprint,
  type Project,
  type RestoreCheck,
  type RestorePreview,
  type RestoreResult,
  type Settings,
  type SnapshotTag,
  type Work,
} from "@factory/core";
import { type ActionId, Bar, dimSeg, keymap, keys, Modals, Panel, plain, RowList, rowsOf, type Seg, styled, theme, tildify, timeCell } from "@factory/tui-kit";
import { BoxRenderable, type KeyEvent, TextRenderable } from "@opentui/core";
import { homedir } from "node:os";
import type { Screen, ScreenContext } from "./shell.ts";

type Focus = "project" | "footprints" | "detail";
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
// The row standing for "before any footprint", where a snapshot at seq 0 sits.
const START = "start";

const KIND: Record<Footprint["kind"], string> = { status: "status", "comment.create": "comment +", "comment.edit": "comment ~", "tag.add": "tag +", "tag.remove": "tag −" };
const isTag = (k: Footprint["kind"]) => k === "tag.add" || k === "tag.remove";
const quote = (s: string | null, n = 40) => (s === null ? "—" : `“${s.length > n ? `${s.slice(0, n - 1)}…` : s}”`);

export function mountSnapshots({ renderer, client, parent, session, quit, moved }: ScreenContext): Screen {
  // ---------- layout ----------
  const root = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", height: "100%" });
  const body = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const left = new BoxRenderable(renderer, { flexDirection: "column", width: "60%", minWidth: 40, flexShrink: 0 });
  const projectP = new Panel(renderer, { name: "Project", key: "1", box: { height: 3, flexShrink: 0 } });
  const projectLine = new TextRenderable(renderer, { content: "", paddingX: 1, wrapMode: "none" });
  projectP.add(projectLine);
  const listP = new Panel(renderer, { name: "Footprints", key: "2", box: { flexGrow: 1 } });
  const list = new RowList(renderer);
  listP.add(list.node);
  listP.scrollsWith(list);
  left.add(projectP.node);
  left.add(listP.node);
  // flexBasis 0: the detail takes the room left, instead of growing to its longest unwrapped line.
  const detailP = new Panel(renderer, { name: "Footprint", key: "0", box: { flexGrow: 1, flexBasis: 0, minWidth: 0 } });
  const details = new TextRenderable(renderer, { content: "", flexGrow: 1, paddingX: 1, wrapMode: "word" });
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
  let settings: Settings | null = null;
  let footprints: Footprint[] = [];
  let snapshots: SnapshotTag[] = [];
  let cards = new Map<string, Card>();
  let works = new Map<string, Work>();
  let focus: Focus = "footprints";
  let note = "";
  let connected = true;
  const follow = new AbortController();

  const cardLabel = (id: string) => {
    const c = cards.get(id);
    return c ? `${c.customId ? `[${c.customId}] ` : ""}${c.name}` : id;
  };
  const tagsAt = (seq: number) => snapshots.filter((s) => s.seq === seq);
  const seqOf = (rowId: string | undefined) => (rowId === undefined || rowId === START ? 0 : (footprints.find((f) => f.id === rowId)?.seq ?? 0));
  // The snapshot to restore from the cursor: on its row, else the nearest one below it.
  const snapshotFrom = (rowId: string | undefined) => {
    const seq = seqOf(rowId);
    return snapshots.filter((s) => s.seq <= seq).sort((a, b) => b.seq - a.seq || b.createdAt - a.createdAt)[0] ?? null;
  };

  // ---------- drawing ----------
  const tagSeg = (seq: number): Seg | undefined => {
    const tags = tagsAt(seq);
    if (!tags.length) return undefined;
    const manual = tags.some((t) => !t.auto);
    return { text: `◆ ${tags.map((t) => t.name).join(", ")}`, fg: manual ? theme.focus : theme.dim, bold: manual };
  };

  const renderProject = () => {
    if (!project) {
      projectLine.content = styled([dimSeg("No project yet")]);
      return;
    }
    const folder = settings?.clickup.folderName;
    projectLine.content = styled([
      { text: plain(project.name), bold: true },
      ...(folder ? [dimSeg(" → "), { text: plain(folder) }] : []),
      dimSeg(`  ${plain(tildify(project.repoPath, homedir()))}`),
    ]);
  };

  const renderList = () => {
    list.empty = project ? "" : "No project yet.";
    const rows = footprints.map((f) => {
      const work = f.workId ? works.get(f.workId) : undefined;
      const change =
        f.kind === "status"
          ? `${f.before ?? "—"} → ${f.after}`
          : isTag(f.kind)
            ? f.target.slice(4)
            : f.kind === "comment.create"
              ? quote(f.after, 30)
              : `${quote(f.before, 14)} → ${quote(f.after, 14)}`;
      return {
        id: f.id,
        time: () => timeCell("finished", Date.now() - f.at),
        title: `${work ? `WO-${work.number} ` : ""}${cardLabel(f.cardId)} · ${KIND[f.kind]} ${change}`,
        label: tagSeg(f.seq),
        mark: f.undoneAt ? { text: "–", fg: theme.dim } : { text: "•", fg: theme.focus },
      };
    });
    if (project) rows.push({ id: START, time: () => ({ text: "", fg: theme.dim }), title: "start: before any footprint", label: tagSeg(0), mark: { text: "·", fg: theme.dim } });
    list.setRows(rows);
    const open = footprints.filter((f) => !f.undoneAt).length;
    listP.footer = footprints.length ? `${open} to undo · ${footprints.length - open} undone` : "";
  };

  const renderDetail = () => {
    const id = list.selected?.id;
    const f = footprints.find((x) => x.id === id);
    const lines: Seg[][] = [];
    if (!project) lines.push([dimSeg("Add a project in the Factory screen first.")]);
    else if (!f) {
      lines.push([{ text: "Before any footprint", bold: true }], []);
      lines.push([dimSeg("A snapshot here undoes everything factory has changed on ClickUp for this project.")]);
      const tags = tagsAt(0);
      if (tags.length) lines.push([], [dimSeg("Snapshots  "), { text: tags.map((t) => t.name).join(", ") }]);
    } else {
      const work = f.workId ? works.get(f.workId) : undefined;
      const row = (k: string, v: Seg[]): Seg[] => [dimSeg(k.padEnd(11)), ...v];
      lines.push([{ text: plain(cardLabel(f.cardId)), bold: true }], []);
      lines.push(row("Change", [{ text: KIND[f.kind] }]));
      if (f.kind === "status") lines.push(row("Status", [{ text: plain(f.before ?? "—") }, dimSeg(" → "), { text: plain(f.after ?? "—"), bold: true }]));
      else if (isTag(f.kind)) lines.push(row("Tag", [{ text: plain(f.target.slice(4)), bold: true }, dimSeg(f.kind === "tag.add" ? "  added" : "  taken off")]));
      else lines.push(row("Comment", [dimSeg(`#${f.target}`)]));
      if (work) lines.push(row("Work", [{ text: plain(`WO-${work.number} ${work.title}`) }]));
      lines.push(row("When", [{ text: new Date(f.at).toLocaleString() }]));
      lines.push(row("State", f.undoneAt ? [dimSeg(`undone ${new Date(f.undoneAt).toLocaleString()}`)] : [{ text: "in ClickUp", fg: theme.focus }]));
      const tags = tagsAt(f.seq);
      if (tags.length) lines.push(row("Snapshots", [{ text: plain(tags.map((t) => `${t.name}${t.auto ? " (auto)" : ""}`).join(", ")) }]));
      if (f.kind !== "status" && !isTag(f.kind)) {
        if (f.before !== null) lines.push([], [dimSeg("Before")], ...plain(f.before).split("\n").map((l): Seg[] => [{ text: l }]));
        lines.push([], [dimSeg(f.kind === "comment.create" ? "Factory wrote" : "After")], ...plain(f.after ?? "").split("\n").map((l): Seg[] => [{ text: l }]));
      }
    }
    details.content = styled(...lines);
  };

  const renderBar = () => {
    const k: [string, string][] =
      focus === "project"
        ? [["enter", "switch project"]]
        : focus === "detail"
          ? [[keymap.hint("snapshots.left"), "back"]]
          : [[keymap.pair("move.down", "move.up"), "move"], [keymap.hint("snapshots.tag"), "tag"], [keymap.hint("snapshots.restore"), "restore"], ...(tagsAt(seqOf(list.selected?.id)).length ? [[keymap.hint("snapshots.delete"), "delete tag"] as [string, string]] : [])];
    k.push([keymap.hint("snapshots.projects"), "projects"], [keymap.hint("app.screens"), "screens"], [keymap.hint("app.quit"), "quit"]);
    const state: string[] = [];
    if (project) state.push(project.name, `${footprints.length} footprint${footprints.length === 1 ? "" : "s"}`, `${snapshots.length} snapshot${snapshots.length === 1 ? "" : "s"}`);
    if (note) state.push(note);
    bar.set({ error: connected ? undefined : "daemon not connected", keys: keys([keymap.hint("app.search"), "search"], [keymap.hint("app.help"), "keys"], ...k), state });
  };

  const renderAll = () => {
    renderProject();
    renderList();
    renderDetail();
    renderBar();
  };

  const setFocus = (f: Focus) => {
    focus = f;
    projectP.focused = f === "project";
    listP.focused = f === "footprints";
    detailP.focused = f === "detail";
    list.focused = f === "footprints";
    renderBar();
    moved?.(true);
  };

  // ---------- data ----------
  const reload = async () => {
    if (!project) return renderAll();
    try {
      const id = project.id;
      let cardList: Card[];
      let workList: Work[];
      [settings, footprints, snapshots, cardList, workList] = await Promise.all([
        client.get<Settings>(`/projects/${id}/settings`),
        client.get<Footprint[]>(`/projects/${id}/footprints?limit=1000`),
        client.get<SnapshotTag[]>(`/projects/${id}/snapshots`),
        client.get<Card[]>(`/projects/${id}/cards`),
        client.get<Work[]>(`/projects/${id}/works`),
      ]);
      cards = new Map(cardList.map((c) => [c.id, c]));
      works = new Map(workList.map((w) => [w.id, w]));
      connected = true;
    } catch (err) {
      note = errText(err);
    }
    renderAll();
  };
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  const reloadSoon = () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void reload(), 250);
  };

  const pickProject = async () => {
    if (modals.open || !projects.length) return;
    const picked = await modals.pick(
      "Projects",
      projects.map((p) => ({ label: p.name, hint: p.repoPath, value: p, current: p.id === project?.id })),
    );
    if (picked) {
      project = picked;
      session.projectId = picked.id;
      await reload();
    }
  };

  // ---------- actions ----------
  const tag = async () => {
    if (!project || modals.open) return;
    const seq = seqOf(list.selected?.id);
    const name = await modals.text("New snapshot", {
      placeholder: "before the SSO test",
      note: [[dimSeg(seq ? "Restoring it undoes the footprints above this row." : "Restoring it undoes every footprint of this project.")]],
      validate: (s) => (s.trim() ? null : "Give it a name."),
    });
    if (!name) return;
    try {
      await client.post(`/projects/${project.id}/snapshots`, { name, seq });
      note = `tagged “${name}”`;
    } catch (err) {
      note = errText(err);
    }
    await reload();
  };

  const untag = async () => {
    if (!project || modals.open) return;
    const tags = tagsAt(seqOf(list.selected?.id));
    if (!tags.length) return;
    const s = tags.length === 1 ? tags[0]! : await modals.pick("Delete which snapshot?", tags.map((t) => ({ label: t.name, hint: t.auto ? "auto" : undefined, value: t })));
    if (!s) return;
    if (!(await modals.confirm(`Delete “${s.name}”?`, [[{ text: "Only the tag goes; nothing changes on ClickUp." }]], "Delete", "Keep it"))) return;
    try {
      await client.del(`/snapshots/${s.id}`);
      note = `deleted “${s.name}”`;
    } catch (err) {
      note = errText(err);
    }
    await reload();
  };

  const opLine = (c: RestoreCheck): Seg[] => {
    const card = plain(cardLabel(c.cardId));
    const what: Seg[] =
      c.kind === "status"
        ? [{ text: `status ${plain(c.expect)}` }, dimSeg(" → "), { text: plain(c.to), bold: true }]
        : c.kind === "tag"
          ? [{ text: c.to === "off" ? "take tag off " : "put tag back " }, { text: plain(c.tag), bold: true }]
          : c.kind === "delete"
            ? [{ text: "delete comment " }, dimSeg(quote(plain(c.expect), 30))]
            : [{ text: "comment back to " }, dimSeg(quote(plain(c.to), 30))];
    const state: Seg[] =
      c.state === "conflict"
        ? [{ text: `  changed since: now ${quote(c.live === null ? null : plain(c.live), 24)}`, fg: theme.waiting }]
        : c.state === "gone"
          ? [dimSeg("  already deleted")]
          : c.state === "done"
            ? [dimSeg("  already back")]
            : [];
    return [{ text: c.state === "conflict" ? "? " : c.state === "ok" ? "• " : "· ", fg: c.state === "conflict" ? theme.waiting : c.state === "ok" ? theme.focus : theme.dim }, { text: `${card}  ` }, ...what, ...state];
  };

  const restore = async () => {
    if (!project || modals.open) return;
    const snap = snapshotFrom(list.selected?.id);
    if (!snap) {
      note = `no snapshot at or below this row: ${keymap.say("snapshots.tag")} tags one`;
      return renderBar();
    }
    let preview: RestorePreview;
    try {
      preview = await modals.busy("Restore", "Reading ClickUp as it is now…", client.post<RestorePreview>(`/snapshots/${snap.id}/restore/plan`, undefined, 120_000));
    } catch (err) {
      await modals.message("Restore", [[{ text: plain(errText(err)), fg: theme.failure }]]);
      return;
    }
    const todo = preview.checks.filter((c) => c.state === "ok" || c.state === "conflict");
    if (!todo.length) {
      await modals.message(`Restore to “${snap.name}”`, [[{ text: preview.footprints ? "ClickUp is already as it was then. Nothing to send." : "Nothing changed since this snapshot." }]]);
      if (preview.footprints) {
        await client.post(`/snapshots/${snap.id}/restore`, { overwrite: [] }).catch(() => {});
        await reload();
      }
      return;
    }
    const conflicts = preview.checks.filter((c) => c.state === "conflict");
    const lines: Seg[][] = [
      [{ text: `${preview.footprints} footprint${preview.footprints === 1 ? "" : "s"} → ${todo.length} request${todo.length === 1 ? "" : "s"}`, bold: true }, dimSeg("  (the final diff)")],
      [],
      ...preview.checks.map(opLine),
      [],
      ...(conflicts.length ? [[{ text: `${conflicts.length} changed since factory did; you'll be asked about each.`, fg: theme.waiting }] as Seg[]] : []),
      [dimSeg("Only ClickUp changes. Works stay as they are: a card back in triage stays in its work until you cancel it.")],
    ];
    const go = await modals.pick(`Restore to “${snap.name}”`, [
      { label: "Continue", value: true, default: true },
      { label: "Back", value: false },
    ], { note: lines, tone: "ask" });
    if (!go) return;
    const overwrite: string[] = [];
    for (const c of conflicts) {
      const body: Seg[][] = [
        [{ text: plain(cardLabel(c.cardId)), bold: true }],
        [],
        [dimSeg("factory left  "), { text: quote(plain(c.expect), 60) }],
        [dimSeg("it's now      "), { text: quote(c.live === null ? null : plain(c.live), 60), fg: theme.waiting }],
        [],
        [
          {
            text:
              c.kind === "status"
                ? `Overwrite sets it to ${quote(plain(c.to))}.`
                : c.kind === "delete"
                  ? "Overwrite deletes the comment, with the edits made since."
                  : c.kind === "tag"
                    ? `Overwrite ${c.to === "off" ? "takes off" : "puts back"} the tag.`
                    : `Overwrite puts back ${quote(plain(c.to), 60)}.`,
          },
        ],
      ];
      if (await modals.confirm("Someone changed this since", body, "Overwrite", "Keep theirs", { safe: true })) overwrite.push(c.id);
    }
    const sending = todo.filter((c) => c.state === "ok" || overwrite.includes(c.id)).length;
    if (!sending) {
      await modals.message("Restore", [[{ text: "Nothing to send: every change was kept as it is." }]]);
      return;
    }
    const sure = await modals.confirm(
      `Restore to “${snap.name}”?`,
      [[{ text: `${sending} request${sending === 1 ? "" : "s"} to ClickUp.` }], [dimSeg("Deleted comments can't be brought back.")]],
      "Restore",
      "Not now",
      { safe: true },
    );
    if (!sure) return;
    try {
      const r = await modals.busy("Restore", "Restoring…", client.post<RestoreResult>(`/snapshots/${snap.id}/restore`, { overwrite }, 120_000));
      const out: Seg[][] = [[{ text: `${r.applied.length} restored`, fg: theme.focus, bold: true }]];
      if (r.skipped.length) out.push([{ text: `${r.skipped.length} kept as someone left them`, fg: theme.waiting }]);
      if (r.gone.length) out.push([dimSeg(`${r.gone.length} already as it was`)]);
      for (const f of r.failed) out.push([{ text: plain(`${f.id}: ${f.error}`), fg: theme.failure }]);
      await modals.message(`Restored to “${snap.name}”`, out);
    } catch (err) {
      await modals.message("Restore", [[{ text: plain(errText(err)), fg: theme.failure }]]);
    }
    await reload();
  };

  // ---------- keys ----------
  const act = (id: ActionId) => {
    const rows = rowsOf(id);
    if (rows !== null) return focus === "project" ? undefined : list.move(rows);
    switch (id) {
      case "snapshots.project":
        return setFocus("project");
      case "snapshots.footprints":
      case "snapshots.left":
        return setFocus("footprints");
      case "snapshots.detail":
        return setFocus("detail");
      case "snapshots.tag":
        return void tag();
      case "snapshots.restore":
        return void restore();
      case "snapshots.delete":
        return void untag();
      case "snapshots.projects":
        return void pickProject();
    }
  };
  // The keys that are no action's: a popup's, tab and enter.
  const onKey = (key: KeyEvent) => {
    if (modals.key(key)) return;
    if (key.name === "tab") setFocus(focus === "detail" ? "footprints" : "detail");
    else if (key.name === "return" || key.name === "enter") {
      if (focus === "project") void pickProject();
      else if (focus === "footprints") setFocus("detail");
    }
  };
  list.onMove = () => {
    renderDetail();
    renderBar();
    moved?.();
  };

  // ---------- start ----------
  client.follow({
    signal: follow.signal,
    onEvent: (e: FactoryEvent) => {
      if (project && e.projectId === project.id && !modals.open) reloadSoon();
    },
    onConnection: (up) => {
      if (up === connected) return;
      connected = up;
      renderBar();
      if (up) reloadSoon();
    },
  });
  const renderKeys = () => {
    projectP.key = keymap.hint("snapshots.project") || undefined;
    listP.key = keymap.hint("snapshots.footprints") || undefined;
    detailP.key = keymap.hint("snapshots.detail") || undefined;
    renderAll();
  };
  const offKeys = keymap.onChange(renderKeys);
  setFocus("footprints");
  renderKeys();
  // The project the other screens are on, else the first.
  const loaded = Promise.withResolvers<void>();
  const load = async () => {
    try {
      projects = await client.get<Project[]>("/projects");
    } catch (err) {
      connected = false;
      note = errText(err);
      return renderBar();
    }
    project = projects.find((p) => p.id === session.projectId) ?? projects[0] ?? null;
    session.projectId = project?.id ?? null;
    await reload();
    loaded.resolve();
  };
  void load();

  return {
    mode: "snapshots",
    fixed: [
      { keys: ["enter"], name: "Open, or switch project" },
      { keys: ["tab"], name: "Into the detail panel and back" },
    ],
    act,
    key: onKey,
    paste: (text) => void modals.paste(text),
    busy: () => modals.open,
    // A snapshot: the row it's a tag on.
    open: async (t) => {
      await loaded.promise;
      if (!snapshots.some((s) => s.id === t.id)) await reload();
      const snap = snapshots.find((s) => s.id === t.id);
      const row = snap?.seq ? footprints.find((f) => f.seq === snap.seq)?.id : START;
      if (!snap || !row) {
        note = "that snapshot isn't in the list";
        return renderBar();
      }
      setFocus("footprints");
      list.select(row);
    },
    // A new snapshot from search is of now: the newest footprint's row.
    run: async (c) => {
      await loaded.promise;
      if (c.name !== "new-snapshot" || modals.open) return;
      setFocus("footprints");
      list.move(-Infinity);
      void tag();
    },
    // Back and forward (history.ts): the row you're on, or the project panel.
    place: () => {
      const row = list.selected?.id;
      const on = focus === "project" ? "project" : `row:${row ?? ""}`;
      return { key: `${project?.id ?? ""}|${on}`, state: { project: project?.id ?? null, focus, row }, blank: !project || (focus !== "project" && !row) };
    },
    restore: async (raw) => {
      const s = raw as { project: string | null; focus: Focus; row?: string } | null;
      await loaded.promise;
      if (!s) return;
      if (s.project && s.project !== project?.id) {
        session.projectId = s.project;
        await load();
      }
      if (s.row) list.select(s.row);
      setFocus(s.focus);
    },
    say: (text) => {
      note = text;
      renderBar();
    },
    // The project may have been switched, or the first one added, in another screen.
    shown: () => {
      if (session.projectId !== (project?.id ?? null)) void load();
    },
    unmount: () => {
      follow.abort();
      offKeys();
      if (reloadTimer) clearTimeout(reloadTimer);
      list.destroy();
    },
  };
}
