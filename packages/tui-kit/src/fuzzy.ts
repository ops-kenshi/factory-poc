// Fuzzy matching, scored as fzf does it: a word matches a text that has its letters in order, and letters that follow
// each other or start a word count for more. Words are separated by spaces; all must match, in any order.
const MATCH = 16;
const RUN = 8;
const WORD_START = 8;
const GAP_START = -3;
const GAP = -1;

export type Hit = { score: number; /** Where the matched letters are in the text. */ at: number[] };

export const queryWords = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

// Same length as the text, so positions hold (some letters get longer in lower case).
const lower = (text: string) => {
  const l = text.toLowerCase();
  return l.length === text.length ? l : text;
};

const startsWord = (text: string, i: number) => i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]!) || (/\p{Ll}/u.test(text[i - 1]!) && /\p{Lu}/u.test(text[i]!));

function matchWord(word: string, text: string, low: string): Hit | null {
  let best: Hit | null = null;
  // From each place its first letter is at, the nearest next letters.
  for (let from = low.indexOf(word[0]!); from >= 0; from = low.indexOf(word[0]!, from + 1)) {
    const at: number[] = [];
    let score = 0;
    let i = from;
    for (const ch of word.split("")) {
      i = low.indexOf(ch, i);
      if (i < 0) break;
      const gap = at.length ? i - at.at(-1)! - 1 : 0;
      score += MATCH + (startsWord(text, i) ? WORD_START : 0) + (at.length ? (gap ? GAP_START + (gap - 1) * GAP : RUN) : 0);
      at.push(i++);
    }
    // Its letters run out from here, so they do from any later place too.
    if (at.length < word.length) break;
    if (!best || score > best.score) best = { score, at };
  }
  return best;
}

/** How well `query` matches `text`, or null when it doesn't. An empty query matches anything, with a score of 0. */
export function fuzzy(query: string, text: string): Hit | null {
  const low = lower(text);
  const at = new Set<number>();
  let score = 0;
  for (const word of queryWords(query)) {
    const hit = matchWord(word, text, low);
    if (!hit) return null;
    score += hit.score;
    for (const i of hit.at) at.add(i);
  }
  return { score, at: [...at].sort((a, b) => a - b) };
}

/** Where each of `words` (lower case) is in `text`, as whole pieces of it. */
export function wordHits(words: string[], text: string): number[] {
  const low = lower(text);
  const at = new Set<number>();
  for (const w of words) for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + w.length)) for (let n = 0; n < w.length; n++) at.add(i + n);
  return [...at].sort((a, b) => a - b);
}
