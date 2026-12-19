import { expect, test } from "bun:test";
import { budgetFromFields, budgetFromText, cardBudget } from "./budget.ts";

test("a budget in the text: the first “budget” with an amount on the same line", () => {
  expect(budgetFromText("MER-001 · agents: 1 · budget: 3 USD · deliver: PR")).toBe(3);
  expect(budgetFromText("Budget: about 3 USD: one install")).toBe(3);
  expect(budgetFromText("budget $1,200.50 for this")).toBe(1200.5);
  expect(budgetFromText("Budget (USD): 7")).toBe(7);
  // An epic's total isn't a budget line; nor is a budget with no amount on its line.
  expect(budgetFromText("Epic · M2 · MER-041 to MER-049 (9 cards) · 51 USD")).toBeNull();
  expect(budgetFromText("No budget yet\n5 cards")).toBeNull();
  expect(budgetFromText(null)).toBeNull();
});

test("a Budget custom field with a number in it wins over the text", () => {
  expect(budgetFromFields([{ name: "Effort", value: 3 }, { name: "Budget (USD)", type: "currency", value: "12" }])).toBe(12);
  expect(budgetFromFields([{ name: "Budget", value: null }, { name: "Budget", value: "" }])).toBeNull();
  expect(budgetFromFields("nope")).toBeNull();
  expect(cardBudget("budget: 3 USD", [{ name: "Budget", value: 8 }])).toBe(8);
  expect(cardBudget("budget: 3 USD", [{ name: "Budget", value: null }])).toBe(3);
});
