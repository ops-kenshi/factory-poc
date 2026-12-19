// What a card says may be spent on it, in USD: a custom field named Budget with a number in it, else the first
// "budget" in its description followed by an amount on the same line ("budget: 3 USD", "Budget: about 3 USD",
// "budget $5"). Null when it says nothing.

// "budget", then on the same line up to 24 characters that aren't a digit, then the amount (1,200 or 2.5).
const IN_TEXT = /\bbudget\b[^\d\n]{0,24}?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?/i;

export function budgetFromText(text: string | null | undefined): number | null {
  const m = text ? IN_TEXT.exec(text) : null;
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, "") + (m[2] ?? ""));
  return Number.isFinite(n) ? n : null;
}

// From a ClickUp task's custom fields (as it sends them): the value of a number or money field named Budget.
export function budgetFromFields(fields: unknown): number | null {
  if (!Array.isArray(fields)) return null;
  for (const f of fields as { name?: unknown; value?: unknown }[]) {
    if (typeof f?.name !== "string" || !/^\s*budget\b/i.test(f.name)) continue;
    const n = typeof f.value === "number" ? f.value : typeof f.value === "string" && f.value.trim() ? Number(f.value) : NaN;
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export const cardBudget = (text: string | null | undefined, fields: unknown): number | null => budgetFromFields(fields) ?? budgetFromText(text);

/** Dollars as people write them: `$3`, `$2.50`, `$0.23`, and `$0.004` under a cent. */
export const dollars = (n: number) => (Number.isInteger(n) ? `$${n}` : n > 0 && n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`);
