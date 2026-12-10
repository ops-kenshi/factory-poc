// The factory's four steps. Each project maps every step to one of its own ClickUp statuses, saved in its settings.
export const STEPS = ["ready for ai", "ai working", "ready for human", "complete"] as const;
export type Step = (typeof STEPS)[number];

const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// A first guess for onboarding, which you confirm or change: for each step, the status that shares the most words
// with the step's name. Each status is used once; a step that shares no word with any status is left empty.
export function guessStatuses(statuses: string[]): Record<Step, string | null> {
  const taken = new Set<string>();
  const guess = {} as Record<Step, string | null>;
  for (const step of STEPS) {
    const wanted = words(step);
    let best: string | null = null;
    let bestShared = 0;
    for (const status of statuses) {
      const shared = words(status).filter((w) => wanted.includes(w)).length;
      if (!taken.has(status) && shared > bestShared) {
        best = status;
        bestShared = shared;
      }
    }
    if (best) taken.add(best);
    guess[step] = best;
  }
  return guess;
}
