// A work's and a job's References (j/k move between them, enter goes to one), and a card's Overview with its
// description, fields and subtasks.
import { expect, test } from "bun:test";
import { type CardDetail, type DaemonClient, defaultSettings, type MachineConfig } from "@factory/core";
import { BoxRenderable, type KeyEvent } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { Keys } from "@factory/tui-kit";
import { mountScreen } from "./screen.ts";

const card = (id: string, customId: string, name: string, workNumber: number | null) => ({
  projectId: "p", id, customId, name, status: "to do", statusType: null, listId: "L", url: `https://app.clickup.com/t/${id}`,
  dateUpdated: 1, syncedAt: 1, goneAt: null, triage: null, triageNote: null, workNumber, tags: [], budgetUsd: workNumber ? 5.5 : null,
});
const detail: CardDetail = {
  markdown: "## Steps\n\nThe **export** button is hidden.\n\n- open the page\n- [x] check mobile",
  priority: "high",
  list: "Sprint 4",
  assignees: ["Sam"],
  startDate: null,
  dueDate: null,
  fields: [{ name: "Points", value: "3" }],
  subtasks: [{ id: "s1", name: "Write the fix", status: "complete", closed: true }],
  checklists: [],
  images: [],
};

// `blocked`: the work builds on WO-2, delivered and in review.
async function open(o: { blocked?: boolean } = {}) {
  const t = await createTestRenderer({ width: 140, height: 40, kittyKeyboard: true });
  const work = {
    id: "w", projectId: "p", number: 1, title: "Show the export button", summary: "Both cards.", rationale: "", status: "pending",
    waitingReason: null, cards: [{ cardId: "a", part: null }, { cardId: "b", part: "the API" }], stages: [], branch: null,
    prUrl: null, cardChanged: false, createdAt: 1, updatedAt: 1, budget: { usd: 11, cards: 2 },
    ...(o.blocked ? { deps: [{ workId: "w2", reason: "calls its endpoint", source: "grouping", mergedAt: null }] } : {}),
  };
  const other = {
    ...work, id: "w2", number: 2, title: "Add the export endpoint", status: "delivered", cards: [], deps: [],
    branch: "factory/wo-2-add-export", prUrl: "https://github.com/o/r/pull/3",
  };
  const job = { id: "j", projectId: "p", workId: "w", type: "planning", state: "failed", payload: {}, attempts: 2, maxAttempts: 2, lastError: "x", updatedAt: 1, createdAt: 1, runs: [] };
  const grouping = { id: "g", projectId: "p", workId: null, type: "work-creation", state: "succeeded", payload: { cards: [{ id: "c" }] }, attempts: 1, maxAttempts: 2, lastError: null, updatedAt: 2, createdAt: 2, runs: [] };
  const answers: Record<string, unknown> = {
    "/projects": [{ id: "p", name: "demo", repoPath: "/demo" }],
    "/projects/p/settings": defaultSettings(),
    "/projects/p/cards": [card("a", "DEMO-1", "Export button is hidden", 1), card("b", "DEMO-2", "Export endpoint", 1), card("c", "DEMO-3", "Fix the logo", null)],
    "/projects/p/works": o.blocked ? [other, work] : [work],
    "/projects/p/jobs": [job, grouping],
    "/works/w": { work, jobs: [job, { ...job, id: "d", type: "development", state: "succeeded", createdAt: 0 }], artifacts: [] },
    "/projects/p/cards/a/detail": detail,
    "/projects/p/cards/b/detail": { ...detail, markdown: "" },
  };
  const client = { get: async (path: string) => answers[path.split("?")[0]!] ?? [], post: async () => ({}), patch: async () => ({}), follow: () => {} } as unknown as DaemonClient;
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const screen = mountScreen({ renderer: t.renderer, client, config: {} as MachineConfig, parent, session: { projectId: "p" }, cwd: "/", quit: () => {} });
  const pressed = new Keys((id) => screen.act(id));
  t.renderer.keyInput.on("keypress", (k: KeyEvent) => {
    const id = screen.busy?.() ? null : pressed.press("factory", k);
    if (id === "waiting") return;
    if (id) screen.act(id);
    else screen.key?.(k);
  });
  const press = async (...ks: string[]) => {
    for (const k of ks) {
      t.mockInput.pressKey(k);
      await Bun.sleep(15);
    }
    for (let i = 0; i < 3; i++) await t.renderOnce();
    return t.captureCharFrame();
  };
  await Bun.sleep(50);
  return { press, end: () => (screen.unmount(), t.renderer.destroy()) };
}

// The detail panel's rows, from the frame (the right part of each line).
const detailOf = (frame: string) => frame.split("\n").map((l) => l.slice(60)).join("\n");

test("a work's References: its cards then its jobs, j/k move between them and enter goes to the card", async () => {
  const s = await open();
  let f = await s.press("3", "RETURN");
  expect(f).toContain("References");
  expect(f).toContain("Budget      $11 · from its 2 cards");
  expect(f).toMatch(/card\s+DEMO-1 Export button is hidden/);
  expect(f).toMatch(/card\s+DEMO-2 Export endpoint.*part: the API/);
  // The job by its phase (a pill), then when it was made.
  expect(f).toMatch(/job\s+\S?\s*Planning\s*\S?\s+made \d+d ago/);
  // Pills of one width, the label centred: what follows starts in one column.
  const rows = f.split("\n").filter((l) => /job\s/.test(l) && l.includes("made"));
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((l) => l.indexOf("made"))).size).toBe(1);
  // Planning is 3 cells narrower than Development: 1 of them on its left, 2 on its right.
  const at = (word: string) => rows.find((l) => l.includes(word))!.indexOf(word);
  expect(at("Planning") - at("Development")).toBe(1);
  f = await s.press("j", "RETURN");
  // The Cards panel has it, and the detail is the card's.
  expect(detailOf(f)).toContain("DEMO-2 · Export endpoint");
  // Read a moment after the cursor rests.
  await Bun.sleep(300);
  expect(await s.press()).toContain("No description.");
  s.end();
});

test("a job's References: its work and the work's cards; grouping's are the cards it was given", async () => {
  const s = await open();
  // Both are finished.
  let f = await s.press("2", "]", "RETURN");
  expect(f).toMatch(/work\s+WO-1 Show the export button/);
  expect(f).toMatch(/card\s+DEMO-2 Export endpoint/);
  f = await s.press("RETURN");
  expect(detailOf(f)).toContain("Both cards.");
  f = await s.press("2", "j", "RETURN");
  expect(f).toMatch(/card\s+DEMO-3 Fix the logo/);
  s.end();
});

test("a card's Overview has what it's filed as, its fields, its description as Markdown and its subtasks", async () => {
  const s = await open();
  await s.press("4", "]", "]");
  await Bun.sleep(300);
  const f = detailOf(await s.press());
  expect(f).toContain("DEMO-1 · Export button is hidden");
  expect(f).toContain("high · Sprint 4 · Sam");
  expect(f).toMatch(/Points\s+3/);
  expect(f).toMatch(/Budget\s+\$5\.5/);
  expect(f).toContain("Steps");
  expect(f).not.toContain("**export**");
  expect(f).toContain("• open the page");
  expect(f).toContain("☑ check mobile");
  expect(f).toContain("Subtasks 1/1");
  s.end();
});

test("a work's Blockers come before its References, and its job and cards show them too", async () => {
  const s = await open({ blocked: true });
  let f = await s.press("3", "RETURN");
  if (!f.includes("Show the export button")) f = await s.press("j", "RETURN");
  const d = detailOf(f);
  expect(d).toContain("Blockers");
  expect(d.indexOf("Blockers")).toBeLessThan(d.indexOf("References"));
  expect(d).toMatch(/work\s+WO-2 Add the export endpoint.*in review/);
  // Blockers come first under the cursor: one down is the first card, whose Overview shows them too.
  f = await s.press("j", "RETURN");
  expect(detailOf(f)).toContain("DEMO-1 · Export button is hidden");
  expect(detailOf(f)).toMatch(/Blockers[\s\S]*work\s+WO-2 Add the export endpoint.*in review/);
  // Enter on it goes to that work.
  f = await s.press("RETURN");
  expect(detailOf(f)).toContain("Add the export endpoint");
  // The job shows its work's.
  f = await s.press("2", "]", "RETURN");
  expect(detailOf(f)).toMatch(/Blockers[\s\S]*work\s+WO-2 Add the export endpoint[\s\S]*References/);
  s.end();
});
