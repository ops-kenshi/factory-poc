// A project's settings: everything chosen in onboarding, editable later on the settings page. Stored per section
// (one row per top-level key), parsed here so missing values fall back to these defaults and a new setting needs no
// migration.
import { prettifyError, z } from "zod";

// The agent jobs that each get their own model.
export const AGENT_JOBS = ["work-creation", "planning", "development", "testing", "learn", "prune"] as const;
export type AgentJob = (typeof AGENT_JOBS)[number];

export const MODELS = ["default", "opus", "sonnet", "haiku", "fable"] as const;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const modelChoice = z.object({
  model: z.enum(MODELS).default("default"),
  effort: z.enum(EFFORTS).default("medium"),
});

// What a project's worktree copy list starts as: files apps commonly need to run but keep out of git (from
// cards-gh's Worktree Files).
export const DEFAULT_WORKTREE_COPY = [
  ".env",
  ".env.*",
  ".envrc",
  ".dev.vars",
  "config/master.key",
  "config/credentials/*.key",
  "docker-compose.override.yml",
  "compose.override.yaml",
  ".claude/settings.local.json",
  "CLAUDE.local.md",
];

// The ClickUp status each step maps to. Empty until picked in onboarding.
const status = z.string().nullable().default(null);

export const settingsSchema = z.strictObject({
  clickup: z
    .object({
      teamId: z.string().default(""),
      folderId: z.string().default(""),
      // Shown in settings; the id is what counts.
      folderName: z.string().default(""),
      // Overrides the folder's lists when set (e.g. for nested folders).
      listIds: z.array(z.string()).default([]),
    })
    .prefault({}),
  statuses: z
    .object({
      "ready for ai": status,
      "ai working": status,
      "ready for human": status,
      complete: status,
    })
    .prefault({}),
  // Cards factory takes in from: a card in any of these is grouped, and once it's in a work factory moves it to
  // "ready for ai". Cards someone moves to "ready for ai" by hand are grouped too.
  triage: z
    .object({
      statuses: z.array(z.string()).default([]),
      // The tag factory puts on a card grouping couldn't take for lack of information (with a comment saying what's
      // missing), and takes off once the card is in a work. Empty: no tag and no comment.
      needsInfoTag: z.string().default("needs more info"),
      // Group cards on its own: after each sync and when settings change. Off, only a regroup you ask for groups them,
      // so restoring a snapshot or moving cards by hand doesn't start grouping on cards that are midway.
      autoGroup: z.boolean().default(true),
    })
    .prefault({}),
  sync: z
    .object({
      intervalMinutes: z.number().positive().default(5),
    })
    .prefault({}),
  git: z
    .object({
      // Empty: found from origin/HEAD when the project is checked.
      baseBranch: z.string().default(""),
    })
    .prefault({}),
  worktree: z
    .object({
      enabled: z.boolean().default(true),
      // Empty: <repo>/.worktrees
      dir: z.string().default(""),
      // Globs copied from the main checkout into each new worktree.
      copy: z.array(z.string()).default(() => [...DEFAULT_WORKTREE_COPY]),
      setup: z.string().default(""),
      teardown: z.string().default(""),
    })
    .prefault({}),
  models: z
    .object({
      "work-creation": modelChoice.prefault({}),
      planning: modelChoice.prefault({}),
      development: modelChoice.prefault({}),
      testing: modelChoice.prefault({}),
      learn: modelChoice.prefault({}),
      prune: modelChoice.prefault({}),
    })
    .prefault({}),
  agent: z
    .object({
      testCommand: z.string().default(""),
      // Extra Bash permission rules for agent runs, e.g. "Bash(just lint *)".
      allowBash: z.array(z.string()).default([]),
      // Folders put before the daemon's PATH for agent runs, the worktree setup and the test command, e.g. the Node
      // version the project needs: "/opt/homebrew/opt/node@22/bin".
      path: z.array(z.string().regex(/^(\/|~\/)[^:\n]*$/, "A folder on PATH starts with / or ~/ and has no colon")).default([]),
      commitTemplate: z.string().default(":sparkles: [{key}] {subject}"),
      // Run the plan's Generate commands (lockfiles and the like, made with the project's own tools) in the worktree
      // before Development, outside Claude's sandbox. Off: they're left for a person, and Development blocks until then.
      generate: z.boolean().default(true),
    })
    .prefault({}),
  // docs/KNOWLEDGE.md. learn: a run after each work, which may add to what's known. prune: one every so often that
  // clears what's redundant or no longer useful.
  knowledge: z
    .object({
      learn: z.boolean().default(true),
      prune: z.boolean().default(true),
      pruneEveryDays: z.number().positive().default(30),
    })
    .prefault({}),
  delivery: z
    .object({
      draftPr: z.boolean().default(false),
    })
    .prefault({}),
});

export type Settings = z.infer<typeof settingsSchema>;
export type SettingsSection = keyof Settings;
export const SETTINGS_SECTIONS = Object.keys(settingsSchema.shape) as SettingsSection[];

// A change to some sections; each given section is merged over the current one.
export type SettingsPatch = { [K in SettingsSection]?: Partial<Settings[K]> };

export const defaultSettings = (): Settings => settingsSchema.parse({});

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// A settings change that doesn't validate. The message lists each problem.
export class SettingsError extends Error {}

// Merges a patch over the current settings (one level deep, per section) and validates the result.
export function applySettingsPatch(current: Settings, patch: unknown): Settings {
  if (!isPlainObject(patch)) throw new SettingsError("A settings change must be an object");
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const before = next[key];
    next[key] = isPlainObject(before) && isPlainObject(value) ? { ...before, ...value } : value;
  }
  const parsed = settingsSchema.safeParse(next);
  if (!parsed.success) throw new SettingsError(prettifyError(parsed.error));
  return parsed.data;
}

// One setting that changed, as `<section>.<key>`.
export interface SettingChange {
  key: string;
  before: unknown;
  after: unknown;
}

export function settingChanges(before: Settings, after: Settings): SettingChange[] {
  return SETTINGS_SECTIONS.flatMap((section) => {
    const a = before[section] as Record<string, unknown>;
    const b = after[section] as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
      .map((k) => ({ key: `${section}.${k}`, before: a[k] ?? null, after: b[k] ?? null }));
  });
}
