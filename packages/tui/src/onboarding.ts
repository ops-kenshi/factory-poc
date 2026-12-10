// Onboarding (plan "TUI → Onboarding"): repo → ClickUp folder → status steps → worktree → models → commands →
// summary. Each step is a popup; esc goes back a step (and, on the first, asks whether to stop).
import {
  type ClonePlan,
  type DaemonClient,
  defaultSettings,
  expandPath,
  looksLikeGitUrl,
  type Project,
  type Settings,
  type SetupRepo,
  type SetupStatuses,
  STEPS,
} from "@factory/core";
import { dimSeg, type Modals, plain, type Seg, theme } from "@factory/tui-kit";
import { basename } from "node:path";
import { basicsFields, browseFolder, form, loadStatuses, modelFields, statusFields, worktreeFields } from "./fields.ts";

type Step = () => Promise<boolean>;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function onboard(m: Modals, client: DaemonClient, o: { cwd: string; existing: Project[] }): Promise<Project | null> {
  const draft: Settings = defaultSettings();
  let repo: SetupRepo | null = null;
  let repoUrl: string | null = null;

  // Asks where to clone `url`, says where the repo will end up, and clones it. The repo's path, or null to go back.
  // A folder from the browser, or typed (t in the browser) when it doesn't exist yet. Null to go back.
  const chooseFolder = async (title: string, start: string, note: Seg[][], placeholder: string): Promise<string | null> => {
    for (;;) {
      const r = await m.browse(title, { start, note, allowType: true });
      if (!r) return null;
      if (r.kind === "path") return r.path;
      const typed = await m.text(title, { initial: `${r.dir === "/" ? "" : r.dir}/`, placeholder, note });
      if (typed) return expandPath(typed, o.cwd);
      start = r.dir;
    }
  };

  const cloneFlow = async (url: string): Promise<string | null> => {
    let folder = o.cwd;
    for (;;) {
      const picked = await chooseFolder(
        "Clone it into which folder?",
        folder,
        [
          [dimSeg("An empty or new folder becomes the repo itself; any other folder gets a new folder for the repo inside it.")],
          [dimSeg("t types a path, for a folder that doesn't exist yet.")],
        ],
        "~/dev/new-folder",
      );
      if (!picked) return null;
      folder = picked;
      let plan: ClonePlan;
      try {
        plan = await client.post<ClonePlan>("/setup/repo/clone-plan", { url, folder: picked });
      } catch (err) {
        await fail("Clone", err);
        continue;
      }
      const at: Seg[] = [{ text: "  " }, { text: plain(plan.path), bold: true }];
      const lines: Seg[][] =
        plan.into === "new"
          ? [[{ text: "That folder has files in it, so factory creates a new folder for the repo:" }], at, [], [dimSeg("The folder you gave stays as it is; the new one is the repo's root.")]]
          : plan.folderExists
            ? [[{ text: "That folder is empty, so the repo is cloned straight into it:" }], at, [], [dimSeg("It becomes the repo's root; no new folder is made.")]]
            : [[{ text: "That folder doesn't exist yet: factory creates it and clones the repo into it:" }], at, [], [dimSeg("It becomes the repo's root.")]];
      if (!(await m.confirm(plan.into === "new" ? "Clone into a new folder?" : "Clone into this folder?", lines, "Clone", "Choose another folder"))) continue;
      try {
        const cloned = await m.busy("Repo", `Cloning ${url}…`, client.post<{ path: string }>("/setup/repo/clone", { url, path: plan.path }, 30 * 60_000));
        return cloned.path;
      } catch (err) {
        await fail("Clone", err);
      }
    }
  };
  let name = "";
  let statuses: SetupStatuses | null = null;
  const fail = (title: string, err: unknown) => m.message(title, [[{ text: plain(errText(err)), fg: theme.failure }]]);

  const inspect = async (path: string): Promise<SetupRepo | null> => {
    try {
      return await m.busy("Repo", "Checking the repo…", client.post<SetupRepo>("/setup/repo/inspect", { path }));
    } catch (err) {
      await fail("Repo", err);
      return null;
    }
  };

  // 1. The repo: ".", another path, or a git URL to clone.
  const pickRepo: Step = async () => {
    for (;;) {
      const choice = await m.pick(
        "Which repo should factory work on?",
        [
          { label: ".", hint: o.cwd, value: "." },
          { label: "Browse for a folder…", value: "browse" },
          { label: "Type a path or a git URL…", value: "type" },
        ],
        { note: [[dimSeg("A folder with a git checkout, or paste a git URL to clone it.")]], cancel: "quit" },
      );
      if (choice === null) return false;
      let input = ".";
      if (choice === "browse") {
        const picked = await chooseFolder(
          "Which folder is the repo?",
          o.cwd,
          [[dimSeg("Folders marked git are repos. A folder inside a repo works too: factory uses the repo's root.")]],
          "~/dev/my-app",
        );
        if (!picked) continue;
        input = picked;
      } else if (choice === "type") {
        const typed = await m.text("Repo folder or git URL", { placeholder: "~/dev/my-app or git@github.com:org/app.git" });
        if (!typed) continue;
        input = typed;
      }
      let path: string;
      const cloning = looksLikeGitUrl(input);
      if (cloning) {
        const cloned = await cloneFlow(input);
        if (!cloned) continue;
        path = cloned;
        repoUrl = input;
      } else path = expandPath(input, o.cwd);
      const info = await inspect(path);
      if (!info) continue;
      repo = info;
      repoUrl ??= info.remoteUrl;
      draft.git.baseBranch = info.baseBranch ?? "";
      draft.agent.testCommand = info.testCommand ?? "";
      const taken = new Set(o.existing.map((p) => p.name));
      const named = await m.text("Project name", {
        initial: name || basename(info.root),
        note: [
          [dimSeg("Repo root: "), { text: plain(info.root) }],
          [
            dimSeg(
              cloning
                ? "  (just cloned)"
                : info.root === info.path
                  ? "  (the folder you picked)"
                  : `  (you picked ${plain(path)}, which is inside this repo, so factory uses the repo's root)`,
            ),
          ],
          [dimSeg(`Base branch: ${info.baseBranch ?? "unknown"} · remote: ${plain(info.remoteUrl ?? "none")}`)]],
        validate: (s) => (!s ? "A name is needed." : taken.has(s) ? `A project named “${s}” exists.` : null),
      });
      if (!named) continue;
      name = named;
      return true;
    }
  };

  // 2. The ClickUp folder, then its statuses.
  const pickFolder: Step = async () => {
    const picked = await browseFolder(m, client);
    if (!picked) return false;
    draft.clickup.teamId = picked.teamId;
    draft.clickup.folderId = picked.folder.id;
    draft.clickup.folderName = picked.folder.name;
    draft.clickup.listIds = [];
    statuses = await loadStatuses(m, client, picked.folder.id, []);
    if (!statuses) return false;
    for (const step of STEPS) draft.statuses[step] = statuses.guess[step] ?? null;
    return true;
  };

  // 3. Status steps.
  const pickStatuses: Step = async () => {
    const s = statusFields(m, draft, statuses!);
    return form(m, `Statuses · ${draft.clickup.folderName}`, s.fields, { note: s.note, check: s.check });
  };

  // 4. Worktree.
  const worktree: Step = () =>
    form(m, "Worktree for each work", worktreeFields(m, draft, client, () => repo!.root), {
      note: () => [[dimSeg("Each work gets its own checkout. Try it to time one against the 30 s target.")]],
    });

  // 5. Models.
  const models: Step = () =>
    form(m, "Model per job", modelFields(m, draft), { note: () => [[dimSeg("default uses Claude Code's own default model.")]] });

  // 6. Commands and basics.
  const basics: Step = () =>
    form(m, "Commands", basicsFields(m, draft), {
      check: () => (draft.agent.testCommand ? null : "Set the test command: Testing runs it as the gate."),
    });

  // 7. Summary.
  let created: Project | null = null;
  const summary: Step = async () => {
    const s = draft;
    const row = (k: string, v: string): Seg[] => [dimSeg(k.padEnd(19)), { text: plain(v) }];
    const body: Seg[][] = [
      row("Project", name),
      row("Repo", repo!.root),
      row("Base branch", s.git.baseBranch || "—"),
      row("ClickUp folder", s.clickup.folderName),
      ...STEPS.map((st) => row(`  ${st}`, s.statuses[st] ?? "—")),
      row("Worktrees", s.worktree.enabled ? `on · setup: ${s.worktree.setup || "none"}` : "off"),
      row("Test command", s.agent.testCommand),
      row("Sync", `every ${s.sync.intervalMinutes} min`),
    ];
    const picked = await m.pick("Ready to add the project", [
      { label: "Save and start syncing", value: true, default: true },
      { label: "Back", value: false },
    ], { note: body });
    if (!picked) return false;
    try {
      created = await m.busy(
        "Project",
        "Saving…",
        client.post<Project>("/projects", { name, repoPath: repo!.root, repoUrl, settings: s }),
      );
      return true;
    } catch (err) {
      await fail("Project", err);
      return false;
    }
  };

  const steps: Step[] = [pickRepo, pickFolder, pickStatuses, worktree, models, basics, summary];
  let i = 0;
  while (i < steps.length) {
    if (await steps[i]!()) i++;
    else if (i > 0) i--;
    else if (await m.confirm("Stop onboarding?", [[{ text: "Nothing is saved yet." }]], "Stop", "Keep going")) return null;
  }
  return created;
}
