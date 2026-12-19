// What the daemon's HTTP API returns. The TUI uses these types; it never reads the db itself.

export interface Health {
  ok: true;
  pid: number;
  startedAt: number;
  // codeVersion() of the code the daemon loaded. Missing from daemons older than the check.
  code?: string;
}

export interface Project {
  id: string;
  name: string;
  repoPath: string;
  repoUrl: string | null;
  createdAt: number;
}

export interface NewProject {
  name: string;
  repoPath: string;
  repoUrl?: string | null;
}

export interface Card {
  projectId: string;
  id: string;
  customId: string | null;
  name: string;
  status: string;
  statusType: string | null;
  listId: string;
  url: string;
  // ClickUp's date_updated, in milliseconds.
  dateUpdated: number;
  // When the daemon last stored a change to it.
  syncedAt: number;
  // Set when the card is no longer in the folder (full sync, later).
  goneAt: number | null;
  // What work creation decided about it, while the card hasn't changed since.
  triage: "ignored" | "needs_human" | null;
  triageNote: string | null;
  // The number (WO-n) of the live work it's in, if any.
  workNumber: number | null;
  // Its ClickUp tags' names, as last synced.
  tags: string[];
  // What it says may be spent on it, in USD (cardBudget), as last synced; null when it says nothing.
  budgetUsd: number | null;
}

// What Claude was given for a run (GET /runs/:id/prompt); null where the run has none.
export interface RunPrompt {
  prompt: string | null;
  system: string | null;
}

/** One of Claude's usage windows: how much of it is used (0-100) and when it starts again (epoch ms). */
export interface UsageWindow {
  used: number;
  resetsAt: number;
}
/** Claude's usage limits as the newest run saw them (GET /usage); null where no run has reported one. */
export interface UsageLimits {
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  /** When the run that reported them started (epoch ms). */
  seenAt: number | null;
}

// A run of a comment's text with its inline formatting.
export interface CommentSpan {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  link?: string;
}

// A line of a comment's rich text, with its line formatting: a list item (with its indent), a header, a quote, code.
export interface CommentLine {
  spans: CommentSpan[];
  list?: "bullet" | "ordered" | "checked" | "unchecked";
  indent?: number;
  header?: number;
  quote?: boolean;
  code?: boolean;
}

// A comment on a card, as GET /projects/:id/cards/:card/comments gives it (newest first).
export interface CardComment {
  id: string;
  author: string;
  text: string;
  // Milliseconds since the epoch.
  date: number;
  // Its rich text as ClickUp keeps it (bold, lists, …), line by line; empty when it has none (text is shown).
  lines: CommentLine[];
  // The images in it, in order: `key` is its attachment's id, for GET /projects/:id/cards/:card/images/:key (null
  // when the card has no copy that downloads: shown by name only).
  images: { key: string | null; name: string }[];
}

// A card as ClickUp has it now, for its detail (GET /projects/:id/cards/:card/detail). A synced card leaves out its
// description, subtasks and attachments, so it's read when the TUI opens the card.
export interface CardDetail {
  // Its description as Markdown (ClickUp's markdown_description), else its plain text; "" when it has none.
  markdown: string;
  priority: string | null;
  // Its list's name.
  list: string | null;
  assignees: string[];
  // Milliseconds since the epoch.
  startDate: number | null;
  dueDate: number | null;
  // Its custom fields that are set, as text.
  fields: { name: string; value: string }[];
  subtasks: { id: string; name: string; status: string; closed: boolean }[];
  checklists: { name: string; items: { name: string; resolved: boolean }[] }[];
  // Its image attachments' keys (attachmentKey), for GET /projects/:id/cards/:card/images/:key.
  images: string[];
}

export interface SyncState {
  projectId: string;
  source: string;
  // The newest date_updated seen; the next sync asks for changes after it (minus an overlap).
  cursorMs: number | null;
  lastStartedAt: number | null;
  lastFinishedAt: number | null;
  lastError: string | null;
}

// One entry of the append-only event log.
export interface FactoryEvent {
  seq: number;
  id: string;
  projectId: string | null;
  kind: string;
  source: string;
  workId: string | null;
  jobId: string | null;
  runId: string | null;
  cardId: string | null;
  // Dedupes events from outside (e.g. "clickup:<card>:<date_updated>").
  externalId: string | null;
  payload: Record<string, unknown>;
  at: number;
}

export type NewEvent = Pick<FactoryEvent, "kind" | "source"> &
  Partial<Pick<FactoryEvent, "projectId" | "workId" | "jobId" | "runId" | "cardId" | "externalId" | "payload">>;

export interface SyncResult {
  fetched: number;
  changed: number;
  cursorMs: number | null;
}

// ---------- onboarding (/setup/*) ----------

export interface SetupNode {
  id: string;
  name: string;
  // A space's colour in ClickUp (`#rrggbb`), when it has one.
  color?: string;
}

export interface SetupFolder extends SetupNode {
  lists: SetupNode[];
}

export interface SetupStatus {
  status: string;
  type?: string;
  color?: string;
  // The ids of the folder's lists that have this status.
  lists: string[];
}

export interface SetupStatuses {
  // Board order.
  statuses: SetupStatus[];
  lists: SetupNode[];
  // Some lists lack some statuses.
  mismatched: boolean;
  // A first guess per step, for you to check.
  guess: Record<string, string | null>;
}

export interface SetupRepo {
  path: string;
  root: string;
  remoteUrl: string | null;
  baseBranch: string | null;
  branch: string | null;
  testCommand: string | null;
}

// A clone always goes into the folder you give, which becomes the repo's root: "folder" when it's empty or missing
// (the clone creates it), "clear" when it has things in it, which are moved aside first (after you confirm).
export interface ClonePlan {
  path: string;
  into: "folder" | "clear";
  // Whether the folder exists already.
  folderExists: boolean;
  // When "clear": how many entries it has, the first few names, and where they'd be moved to.
  contents?: { count: number; names: string[]; holdIn: string };
}

export interface SetupStep {
  name: string;
  ok: boolean;
  ms: number;
  output: string;
}

export interface WorktreeTry {
  ok: boolean;
  // Time to a ready worktree (add + copy + setup).
  ms: number;
  steps: SetupStep[];
  error?: string;
}

// The target for a ready worktree.
export const WORKTREE_TARGET_MS = 30_000;
