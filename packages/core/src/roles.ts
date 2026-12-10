// The four status roles a project maps onto its ClickUp folder's statuses, and the similarity check that
// pre-picks them in onboarding.

export const ROLES = ["ready_for_ai", "ai_working", "ready_for_human", "complete"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  ready_for_ai: "ready for ai",
  ai_working: "ai working",
  ready_for_human: "ready for human",
  complete: "complete",
};

export interface StatusOption {
  status: string;
  // ClickUp's status type: "open", "custom", "done" or "closed".
  type?: string;
}

export interface RoleMatch {
  status: string;
  score: number;
}

// Below this, a role is left for you to pick.
export const MIN_SCORE = 0.3;

// Words that mean the same thing for matching. Each maps to the word the role names use.
const SYNONYMS: Record<string, string> = {
  wip: "working",
  doing: "working",
  progress: "working",
  ongoing: "working",
  active: "working",
  started: "working",
  dev: "working",
  development: "working",
  review: "human",
  reviewing: "human",
  qa: "human",
  approval: "human",
  done: "complete",
  closed: "complete",
  shipped: "complete",
  merged: "complete",
  finished: "complete",
  resolved: "complete",
  completed: "complete",
  released: "complete",
  bot: "ai",
  agent: "ai",
  claude: "ai",
  todo: "ready",
};

const STOPWORDS = new Set(["for", "to", "the", "a", "an", "in", "by", "of", "be", "is"]);

export function tokens(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w && !STOPWORDS.has(w));
  return [...new Set(words.map((w) => SYNONYMS[w] ?? w))];
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[b.length]!;
}

// 0..1: the higher of word overlap (Jaccard, after synonyms) and edit similarity of the normalized names.
// A done/closed status gets a bonus for "complete".
export function similarity(role: Role, option: StatusOption): number {
  const r = tokens(ROLE_LABELS[role]);
  const s = tokens(option.status);
  const shared = r.filter((w) => s.includes(w)).length;
  const union = new Set([...r, ...s]).size;
  const jaccard = union ? shared / union : 0;
  const a = r.join(" ");
  const b = s.join(" ");
  const edit = a.length || b.length ? 1 - levenshtein(a, b) / Math.max(a.length, b.length) : 0;
  const bonus = role === "complete" && (option.type === "closed" || option.type === "done") ? 0.2 : 0;
  return Math.min(1, Math.max(jaccard, edit) + bonus);
}

// Every status scored for one role, best first. For the picker.
export function rank(role: Role, options: StatusOption[]): RoleMatch[] {
  return options
    .map((o) => ({ status: o.status, score: similarity(role, o) }))
    .sort((x, y) => y.score - x.score);
}

// The best assignment of distinct statuses to the roles: the highest total score, counting only matches of at
// least MIN_SCORE. A role with no good match is null.
export function suggestRoles(options: StatusOption[]): Record<Role, RoleMatch | null> {
  const scores = ROLES.map((role) => options.map((o) => similarity(role, o)));
  let best = { total: -1, picks: ROLES.map(() => -1) };

  const walk = (i: number, used: Set<number>, picks: number[], total: number): void => {
    if (i === ROLES.length) {
      if (total > best.total) best = { total, picks: [...picks] };
      return;
    }
    walk(i + 1, used, [...picks, -1], total);
    for (let s = 0; s < options.length; s++) {
      const score = scores[i]![s]!;
      if (used.has(s) || score < MIN_SCORE) continue;
      used.add(s);
      walk(i + 1, used, [...picks, s], total + score);
      used.delete(s);
    }
  };
  walk(0, new Set(), [], 0);

  const result = {} as Record<Role, RoleMatch | null>;
  ROLES.forEach((role, i) => {
    const s = best.picks[i]!;
    result[role] = s < 0 ? null : { status: options[s]!.status, score: scores[i]![s]! };
  });
  return result;
}
