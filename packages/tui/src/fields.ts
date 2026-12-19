// The settings editors, shared by onboarding and the settings page: each section is a popup pick list of fields
// (label, current value dim on the right); enter edits one, "Continue" (or "Save") ends the section.
import {
  AGENT_JOBS,
  type DaemonClient,
  EFFORTS,
  MODELS,
  type Settings,
  type SetupFolder,
  type SetupNode,
  type SetupStatuses,
  STEPS,
  type Step,
  WORKTREE_TARGET_MS,
  type WorktreeTry,
} from "@factory/core";
import { cut, dimSeg, folderIcon, listIcon, type Modals, type PickItem, plain, type Seg, spaceIcon, theme, type TreeSource, workspaceIcon } from "@factory/tui-kit";
import { RGBA } from "@opentui/core";

export type Field = { label: string; value: () => string; edit: () => Promise<void> };

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

// A list of fields. Resolves true on "Continue" (once `check` passes), false on esc. Esc after a field changed asks
// first whether to keep the change, so a toggle isn't dropped without a word.
export async function form(
  m: Modals,
  title: string,
  fields: Field[],
  o: { note?: () => Seg[][]; done?: string; check?: () => string | null } = {},
): Promise<boolean> {
  const done = o.done ?? "Continue";
  const values = () => fields.map((f) => f.value());
  const before = values();
  let at = 0;
  for (;;) {
    const items: PickItem<number>[] = fields.map((f, i) => ({ label: f.label, hint: f.value() || "—", value: i }));
    items.push({ label: done, value: -1 });
    let picked = await m.pick(title, items, { note: o.note?.(), start: at });
    if (picked === null) {
      const now = values();
      const changed = fields.filter((_, i) => now[i] !== before[i]).map((f) => f.label);
      if (!changed.length) return false;
      const keep = await m.pick(
        `${done} the changes?`,
        [
          { label: done, value: "done" as const, default: true },
          { label: "Discard them", value: "discard" as const },
          { label: "Keep editing", value: "edit" as const },
        ],
        { note: [[dimSeg(`Changed: ${changed.join(", ")}`)]], tone: "ask" },
      );
      if (keep === "discard") return false;
      if (keep !== "done") continue;
      picked = -1;
    }
    if (picked === -1) {
      const problem = o.check?.();
      if (!problem) return true;
      await m.message(title, [[{ text: plain(problem), fg: theme.waiting }]], "ask");
      at = fields.length;
      continue;
    }
    at = picked;
    await fields[picked]!.edit();
  }
}

// A form's fields as its list shows them (label, then the value dim), for a box that previews the form.
export function fieldRows(fields: Field[], done = "Continue"): Seg[][] {
  const w = Math.min(36, Math.max(...fields.map((f) => Bun.stringWidth(f.label)), Bun.stringWidth(done), 4));
  return fields.map((f) => [{ text: `  ${plain(f.label).padEnd(w)}` }, dimSeg(`  ${cut(plain(f.value() || "—"), 72 - w - 12)}`)]);
}

export const textField = (
  m: Modals,
  label: string,
  get: () => string,
  set: (v: string) => void,
  o: { note?: Seg[][]; placeholder?: string; validate?: (s: string) => string | null } = {},
): Field => ({
  label,
  value: get,
  edit: async () => {
    const v = await m.text(label, { initial: get(), ...o });
    if (v !== null) set(v);
  },
});

// A list of strings, edited as one comma-separated line.
export const listField = (m: Modals, label: string, get: () => string[], set: (v: string[]) => void, note?: Seg[][]): Field => ({
  label,
  value: () => get().join(", "),
  edit: async () => {
    const v = await m.text(label, { initial: get().join(", "), note: note ?? [[dimSeg("Separate entries with commas.")]] });
    if (v !== null) set(v.split(",").map((s) => s.trim()).filter(Boolean));
  },
});

export const toggleField = (label: string, get: () => boolean, set: (v: boolean) => void): Field => ({
  label,
  value: () => (get() ? "on" : "off"),
  edit: async () => set(!get()),
});

export async function choose<T extends string>(m: Modals, title: string, options: readonly T[], current: T): Promise<T | null> {
  return m.pick(
    title,
    options.map((o) => ({ label: o, value: o, current: o === current })),
  );
}

// ---------- ClickUp ----------

// Where factory reads cards from: a whole folder (every list in it), or one list of it.
export type ClickUpSource = { teamId: string; folder: SetupFolder; list: SetupNode | null };
// The settings a picked source sets: one list syncs only that list (clickup.listIds), named after its folder.
export const sourceSettings = (s: ClickUpSource) => ({
  teamId: s.teamId,
  folderId: s.folder.id,
  folderName: s.list ? `${s.folder.name} › ${s.list.name}` : s.folder.name,
  listIds: s.list ? [s.list.id] : [],
});

// The ClickUp folder or list, in a tree like lazygit's: workspaces, their spaces (each in its ClickUp colour where it
// has one), their folders and each folder's lists under it. Enter on a folder picks all its lists, on a list only that
// one. The workspace starts open when there's only one.
export async function browseFolder(m: Modals, client: DaemonClient): Promise<ClickUpSource | null> {
  let teams: SetupNode[];
  try {
    teams = await m.busy("ClickUp", "Loading workspaces…", client.get<SetupNode[]>("/setup/clickup/teams"));
  } catch (err) {
    await m.message("ClickUp", [[{ text: plain(errText(err)), fg: theme.failure }]]);
    return null;
  }
  const folders = new Map<string, SetupFolder>();
  const lists = (n: number) => `${n} list${n === 1 ? "" : "s"}`;
  const source: TreeSource = {
    children: async (path) => {
      if (path.length === 0) return { items: teams.map((t) => ({ id: t.id, label: t.name, open: true, icon: workspaceIcon() })) };
      if (path.length === 1) {
        const spaces = await client.get<SetupNode[]>(`/setup/clickup/teams/${path[0]!.id}/spaces`);
        return { items: spaces.map((s) => ({ id: s.id, label: s.name, open: true, icon: spaceIcon(colorOf(s.color)) })) };
      }
      if (path.length === 2) {
        const found = await client.get<SetupFolder[]>(`/setup/clickup/spaces/${path[1]!.id}/folders`);
        for (const f of found) folders.set(f.id, f);
        return {
          items: found.map((f) => ({ id: f.id, label: f.name, tag: lists(f.lists.length), pick: true, open: f.lists.length > 0, icon: folderIcon(false), openIcon: folderIcon(true) })),
        };
      }
      // A folder's lists: one of them can be picked instead of the whole folder.
      const f = folders.get(path[2]!.id);
      return { items: (f?.lists ?? []).map((l) => ({ id: l.id, label: l.name, pick: true, icon: listIcon() })) };
    },
    empty: "nothing in here",
    // `/` finds folders and lists in spaces and folders that aren't open.
    deepSearch: true,
    where: (path) => (path.length ? path.map((p) => p.label).join(" › ") : "ClickUp"),
  };
  return m.tree("Which ClickUp folder or list?", source, {
    expand: teams.length === 1 ? [[{ id: teams[0]!.id, label: teams[0]!.name }]] : [],
    pick: (path, item) => {
      // Under a folder: one of its lists.
      const folder = path.length === 3 ? folders.get(path[2]!.id)! : folders.get(item.id)!;
      return { teamId: path[0]!.id, folder, list: path.length === 3 ? (folder.lists.find((l) => l.id === item.id) ?? null) : null };
    },
  });
}

// A space's colour as ClickUp gives it (`#rrggbb`); anything else is left out.
function colorOf(hex: string | undefined): RGBA | undefined {
  return hex && /^#[0-9a-f]{6}$/i.test(hex) ? RGBA.fromHex(hex) : undefined;
}

export async function loadStatuses(m: Modals, client: DaemonClient, folderId: string, listIds: string[]): Promise<SetupStatuses | null> {
  const q = listIds.length ? `?lists=${listIds.join(",")}` : "";
  try {
    return await m.busy("ClickUp", "Reading the folder's statuses…", client.get<SetupStatuses>(`/setup/clickup/folders/${folderId}/statuses${q}`));
  } catch (err) {
    await m.message("ClickUp", [[{ text: plain(errText(err)), fg: theme.failure }]]);
    return null;
  }
}

// "(none)" in a status list (esc resolves null, so it can't be null too).
const NONE = "\u0000none";

// Triage first (the statuses factory takes cards in from, several allowed), then the four steps, each mapped to one of
// the folder's statuses. The guess is filled in; you confirm or change each.
export function statusFields(m: Modals, draft: Settings, s: SetupStatuses): { fields: Field[]; check: () => string | null; note: () => Seg[][] } {
  const total = s.lists.length;
  const triage: Field = {
    label: "triage",
    value: () => (draft.triage.statuses.length ? draft.triage.statuses.join(", ") : "none"),
    edit: async () => {
      const steps = new Set(STEPS.map((st) => draft.statuses[st]).filter(Boolean));
      const items = s.statuses
        .filter((st) => !steps.has(st.status))
        .map((st) => ({
          label: st.status,
          hint: st.lists.length < total ? `in ${st.lists.length} of ${total} lists` : st.type === "closed" ? "closed" : undefined,
          value: st.status,
        }));
      const note: Seg[][] = [
        [{ text: "Cards in these statuses are grouped into works, and moved to “ready for ai” once they're in one." }],
        [dimSeg("Cards someone moves to “ready for ai” by hand are grouped too. The four steps' own statuses aren't listed.")],
      ];
      const picked = await m.pickMany("Triage statuses", items, { chosen: draft.triage.statuses, note });
      if (picked) draft.triage.statuses = picked;
    },
  };
  const stepFields = STEPS.map(
    (step): Field => ({
      label: step,
      value: () => draft.statuses[step] ?? "",
      edit: async () => {
        const items: PickItem<string>[] = s.statuses.map((st) => ({
          label: st.status,
          hint: st.lists.length < total ? `in ${st.lists.length} of ${total} lists` : st.type === "closed" ? "closed" : undefined,
          value: st.status,
          current: draft.statuses[step] === st.status,
          default: s.guess[step] === st.status,
        }));
        items.push({ label: "(none)", value: NONE, current: draft.statuses[step] === null });
        const picked = await m.pick(`Status for “${step}”`, items, { cancel: "keep" });
        if (picked !== null) draft.statuses[step] = picked === NONE ? null : picked;
      },
    }),
  );
  const fields = [triage, ...stepFields];
  const check = () => {
    const required: Step[] = ["ready for ai", "ai working", "ready for human"];
    const missing = required.filter((st) => !draft.statuses[st]);
    if (missing.length) return `Pick a status for ${missing.join(", ")}.`;
    const used = STEPS.map((st) => draft.statuses[st]).filter((v): v is string => !!v);
    const dup = used.find((v, i) => used.indexOf(v) !== i);
    if (dup) return `“${dup}” is used for two steps. Each step needs its own status.`;
    const both = draft.triage.statuses.find((t) => used.includes(t));
    return both ? `“${both}” is a triage status and a step. Take it out of one.` : null;
  };
  const note = (): Seg[][] => {
    const lines: Seg[][] = [[dimSeg("A first guess is filled in. Check every row.")]];
    const partial = STEPS.map((st) => draft.statuses[st]).filter(
      (v) => v && (s.statuses.find((x) => x.status === v)?.lists.length ?? total) < total,
    );
    if (partial.length) lines.push([{ text: `Not in every list: ${partial.join(", ")}. Moving a card there can fail.`, fg: theme.waiting }]);
    return lines;
  };
  return { fields, check, note };
}

// ---------- worktree ----------

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function tryColor(t: WorktreeTry) {
  if (!t.ok || t.ms > 2 * WORKTREE_TARGET_MS) return theme.failure;
  return t.ms > WORKTREE_TARGET_MS ? theme.waiting : theme.focus;
}

export const tryLabel = (t: WorktreeTry) => (t.ok ? `${secs(t.ms)} / ${secs(WORKTREE_TARGET_MS)}` : "failed");

export function worktreeFields(m: Modals, draft: Settings, client: DaemonClient, repoPath: () => string): Field[] {
  const w = draft.worktree;
  let last: WorktreeTry | null = null;
  return [
    toggleField("Use worktrees", () => w.enabled, (v) => (w.enabled = v)),
    textField(m, "Folder", () => w.dir, (v) => (w.dir = v), { placeholder: "<repo>/.worktrees", note: [[dimSeg("Relative to the repo. Empty: .worktrees")]] }),
    listField(m, "Files to copy", () => w.copy, (v) => (w.copy = v), [
      [dimSeg("Globs from the repo root, copied into each new worktree (files git doesn't have, like .env).")],
      [dimSeg("Separate entries with commas.")],
    ]),
    textField(m, "Setup command", () => w.setup, (v) => (w.setup = v), {
      placeholder: "e.g. bun install",
      note: [[dimSeg("Runs in each new worktree. $FACTORY_WORKTREE, $FACTORY_MAIN and $FACTORY_BRANCH are set.")]],
    }),
    textField(m, "Teardown command", () => w.teardown, (v) => (w.teardown = v), { placeholder: "e.g. docker compose down" }),
    {
      label: "Try it",
      value: () => (last ? tryLabel(last) : "creates a throwaway worktree and times it"),
      edit: async () => {
        try {
          last = await m.busy(
            "Worktree",
            "Creating a throwaway worktree…",
            client.post<WorktreeTry>("/setup/worktree/try", { repoPath: repoPath(), base: draft.git.baseBranch || undefined, worktree: w, path: draft.agent.path }, 15 * 60_000),
          );
        } catch (err) {
          await m.message("Worktree", [[{ text: plain(errText(err)), fg: theme.failure }]]);
          return;
        }
        const body: Seg[][] = [[{ text: tryLabel(last), fg: tryColor(last), bold: true }, dimSeg("  to a ready worktree")], []];
        for (const s of last.steps) {
          body.push([{ text: s.ok ? "✓ " : "✗ ", fg: s.ok ? theme.focus : theme.failure }, { text: s.name.padEnd(22) }, dimSeg(secs(s.ms))]);
        }
        const failed = last.steps.find((s) => !s.ok);
        if (failed?.output) {
          body.push([]);
          for (const line of failed.output.split("\n").slice(-5)) body.push([dimSeg(plain(line))]);
        }
        if (last.ok && last.ms > WORKTREE_TARGET_MS) body.push([], [{ text: "Over the 30 s target: the setup command is the usual cause.", fg: theme.waiting }]);
        await m.message("Worktree", body, last.ok ? "ok" : "ask");
      },
    },
  ];
}

// ---------- models ----------

export const modelFields = (m: Modals, draft: Settings): Field[] =>
  AGENT_JOBS.map((job) => ({
    label: job,
    value: () => `${draft.models[job].model} · ${draft.models[job].effort}`,
    edit: async () => {
      const model = await choose(m, `Model for ${job}`, MODELS, draft.models[job].model);
      if (!model) return;
      const effort = await choose(m, `Effort for ${job}`, EFFORTS, draft.models[job].effort);
      if (!effort) return;
      draft.models[job] = { model, effort };
    },
  }));

// ---------- commands and basics ----------

export function basicsFields(m: Modals, draft: Settings): Field[] {
  return [
    textField(m, "Base branch", () => draft.git.baseBranch, (v) => (draft.git.baseBranch = v), { note: [[dimSeg("Works branch from origin/<base>; PRs target it.")]] }),
    textField(m, "Test command", () => draft.agent.testCommand, (v) => (draft.agent.testCommand = v), {
      note: [[dimSeg("Testing runs this itself as the gate; it must exit 0.")]],
    }),
    listField(m, "Extra Bash rules", () => draft.agent.allowBash, (v) => (draft.agent.allowBash = v), [
      [dimSeg("Permission rules for agent runs, e.g. Bash(just lint *). Separate with commas.")],
    ]),
    listField(m, "Folders first on PATH", () => draft.agent.path, (v) => (draft.agent.path = v), [
      [dimSeg("For agent runs, the worktree setup and the test command. Say, the Node version it needs:")],
      [dimSeg("/opt/homebrew/opt/node@24/bin. Separate with commas.")],
    ]),
    toggleField("Run generate commands", () => draft.agent.generate, (v) => (draft.agent.generate = v)),
    textField(m, "Commit template", () => draft.agent.commitTemplate, (v) => (draft.agent.commitTemplate = v), {
      note: [[dimSeg("{key} is the card's code, {subject} the commit subject.")]],
      validate: (s) => (s.includes("{subject}") ? null : "It needs {subject}."),
    }),
    textField(
      m,
      "Sync every (minutes)",
      () => String(draft.sync.intervalMinutes),
      (v) => (draft.sync.intervalMinutes = Number(v)),
      { validate: (s) => (Number(s) > 0 ? null : "A number of minutes above 0.") },
    ),
    toggleField("Draft PRs", () => draft.delivery.draftPr, (v) => (draft.delivery.draftPr = v)),
    toggleField("Group cards by itself", () => draft.triage.autoGroup, (v) => (draft.triage.autoGroup = v)),
    textField(m, "Needs-info tag", () => draft.triage.needsInfoTag, (v) => (draft.triage.needsInfoTag = v.trim()), {
      note: [
        [dimSeg("Put on cards grouping couldn't take for lack of information, with a [factory] comment saying what's missing.")],
        [dimSeg("Taken off once the card is in a work. Empty: no tag and no comment.")],
      ],
    }),
  ];
}

// ---------- knowledge ----------

export const knowledgeFields = (m: Modals, draft: Settings): Field[] => [
  toggleField("Learn from works", () => draft.knowledge.learn, (v) => (draft.knowledge.learn = v)),
  toggleField("Prune by itself", () => draft.knowledge.prune, (v) => (draft.knowledge.prune = v)),
  textField(
    m,
    "Prune every (days)",
    () => String(draft.knowledge.pruneEveryDays),
    (v) => (draft.knowledge.pruneEveryDays = Number(v)),
    { validate: (s) => (Number(s) > 0 ? null : "A number of days above 0."), note: [[dimSeg("Archives what's redundant or no longer useful, once there are 10 unpinned entries.")]] },
  ),
];
