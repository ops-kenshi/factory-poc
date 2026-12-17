// Settings (`,`): the onboarding sections again, for a saved project. Each section is edited on a copy and saved
// (PATCH) when you pick "Save"; esc leaves it unchanged.
import { type DaemonClient, type Project, type Settings, type SettingsSection, type SetupStatuses, STEPS } from "@factory/core";
import { dimSeg, type Modals, type PickDetail, plain, theme } from "@factory/tui-kit";
import { basicsFields, browseFolder, fieldRows, form, knowledgeFields, loadStatuses, modelFields, statusFields, worktreeFields } from "./fields.ts";

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

// The statuses form's fields read only the draft; the folder's statuses are needed only to edit them.
const NO_STATUSES: SetupStatuses = { statuses: [], lists: [], mismatched: false, guess: {} };

export async function editSettings(m: Modals, client: DaemonClient, project: Project, o: { alias: string }): Promise<void> {
  let current: Settings;
  try {
    current = await client.get<Settings>(`/projects/${project.id}/settings`);
  } catch (err) {
    await m.message("Settings", [[{ text: plain(errText(err)), fg: theme.failure }]]);
    return;
  }
  const save = async (draft: Settings, sections: SettingsSection[]) => {
    const patch = Object.fromEntries(sections.map((s) => [s, draft[s]]));
    try {
      current = await m.busy("Settings", "Saving…", client.patch<Settings>(`/projects/${project.id}/settings`, patch));
    } catch (err) {
      await m.message("Settings", [[{ text: plain(errText(err)), fg: theme.failure }]]);
    }
  };
  const copy = () => structuredClone(current);

  type Row = "clickup" | "statuses" | "worktree" | "models" | "basics" | "knowledge" | "token";
  let at = 0;
  for (;;) {
    const c = current;
    // What each row holds, shown in the box under the list as its form lists it: enter edits it in that box.
    const detail: Record<Row, PickDetail["rows"]> = {
      clickup: [[{ text: `  ${"Folder".padEnd(16)}` }, dimSeg(`  ${plain(c.clickup.folderName || c.clickup.folderId || "—")}`)], [], [dimSeg("  Enter browses ClickUp for another folder, then its statuses.")]],
      statuses: fieldRows(statusFields(m, c, NO_STATUSES).fields, "Save"),
      worktree: fieldRows(worktreeFields(m, c, client, () => project.repoPath), "Save"),
      models: fieldRows(modelFields(m, c), "Save"),
      basics: fieldRows(basicsFields(m, c), "Save"),
      knowledge: fieldRows(knowledgeFields(m, c), "Save"),
      token: [[dimSeg("  Kept in the macOS keychain; the TUI never sees it.")]],
    };
    const rows: { label: string; value: Row }[] = [
      { label: "ClickUp folder", value: "clickup" },
      { label: "Statuses", value: "statuses" },
      { label: "Worktree", value: "worktree" },
      { label: "Models", value: "models" },
      { label: "Commands", value: "basics" },
      { label: "Knowledge", value: "knowledge" },
      { label: "ClickUp token", value: "token" },
    ];
    const picked = await m.pick(`Settings · ${project.name}`, rows, {
      start: at,
      cancel: "close",
      filter: false,
      enter: "edit",
      detail: (r): PickDetail => ({ title: r.label, rows: detail[r.value] }),
    });
    if (picked === null) return;
    at = rows.findIndex((r) => r.value === picked);
    const draft = copy();
    switch (picked) {
      case "clickup": {
        const folder = await browseFolder(m, client);
        if (!folder) break;
        draft.clickup = { ...draft.clickup, teamId: folder.teamId, folderId: folder.folder.id, folderName: folder.folder.name, listIds: [] };
        const s = await loadStatuses(m, client, folder.folder.id, []);
        if (!s) break;
        for (const step of STEPS) draft.statuses[step] = s.statuses.some((x) => x.status === draft.statuses[step]) ? draft.statuses[step] : (s.guess[step] ?? null);
        draft.triage.statuses = draft.triage.statuses.filter((t) => s.statuses.some((x) => x.status === t));
        const f = statusFields(m, draft, s);
        if (await form(m, `Statuses · ${folder.folder.name}`, f.fields, { note: f.note, check: f.check, done: "Save" })) await save(draft, ["clickup", "statuses", "triage"]);
        break;
      }
      case "statuses":
        await m.docked(async () => {
          const s = await loadStatuses(m, client, draft.clickup.folderId, draft.clickup.listIds);
          if (!s) return;
          const f = statusFields(m, draft, s);
          if (await form(m, "Statuses", f.fields, { note: f.note, check: f.check, done: "Save" })) await save(draft, ["statuses", "triage"]);
        });
        break;
      case "worktree":
        await m.docked(async () => {
          if (await form(m, "Worktree", worktreeFields(m, draft, client, () => project.repoPath), { done: "Save" })) await save(draft, ["worktree"]);
        });
        break;
      case "models":
        await m.docked(async () => {
          if (await form(m, "Model per job", modelFields(m, draft), { done: "Save" })) await save(draft, ["models"]);
        });
        break;
      case "basics":
        await m.docked(async () => {
          if (await form(m, "Commands", basicsFields(m, draft), { done: "Save" })) await save(draft, ["git", "agent", "sync", "delivery", "triage"]);
        });
        break;
      case "knowledge":
        await m.docked(async () => {
          if (await form(m, "Knowledge", knowledgeFields(m, draft), { done: "Save" })) await save(draft, ["knowledge"]);
        });
        break;
      case "token":
        await m.docked(() => m.message("ClickUp token", [
          [{ text: "The token stays in the macOS keychain; the TUI never sees it." }],
          [],
          [{ text: "To change it, quit and run " }, { text: "just preflight", bold: true }, { text: " in the factory repo," }],
          [{ text: `then ${o.alias} restart.` }],
        ]));
        break;
    }
  }
}
