import { expect, test } from "bun:test";
import type { Card, Job, Project, SnapshotTag, Work } from "@factory/core";
import { described, entries, find, type PaletteData } from "./palette.ts";

const card = (id: string, name: string, dateUpdated: number) => ({ id, customId: `P-${id}`, name, status: "to do", url: `https://x/${id}`, dateUpdated, workNumber: null }) as Card;
const work = (number: number, title: string, status: Work["status"]) => ({ id: `w${number}`, number, title, summary: "", status, cards: [], updatedAt: 10 * number, prUrl: null, branch: null }) as unknown as Work;
const data = (o: Partial<PaletteData> = {}): PaletteData => ({
  projects: [{ id: "p", name: "demo", repoPath: "/demo" } as Project],
  projectId: "p",
  cards: [card("1", "Faster invoices", 5), card("2", "Export button", 1)],
  descriptions: { "1": "The export takes a minute." },
  works: [work(1, "Login", "pending"), work(2, "Nav", "active"), work(3, "Webhooks", "waiting"), work(4, "Old", "delivered")],
  jobs: [{ id: "j", type: "planning", workId: "w2", state: "leased", payload: {}, attempts: 1, maxAttempts: 2, updatedAt: 99, lastError: null } as unknown as Job],
  snapshots: [{ id: "s", name: "before go", auto: true, createdAt: 3 } as SnapshotTag],
  knowledge: { entries: [], proposed: [] },
  screens: [{ id: "logs", name: "Logs" }],
  ...o,
});
const titles = (q: string, kind: Parameters<typeof find>[2] = null, d = data()) => find(entries(d), q, kind).map((e) => e.title);

test("each filter has its own kind; a work's actions are the ones its keys have", () => {
  expect(titles("", "card")).toEqual(["P-1 Faster invoices", "P-2 Export button"]);
  expect(titles("", "job")).toEqual(["Planning · WO-2"]);
  expect(titles("", "snapshot")).toEqual(["before go"]);
  expect(titles("WO-", "command")).toEqual(expect.arrayContaining(["Go on WO-1 · Login", "Cancel WO-1 · Login", "Attach to WO-2 · Nav", "Cancel WO-2 · Nav", "Retry WO-3 · Webhooks", "Plan again WO-3 · Webhooks", "Cancel WO-3 · Webhooks"]));
  expect(titles("WO-", "command")).toHaveLength(7);
});

test("with nothing typed: the latest two of each kind, then screens, projects and commands", () => {
  const all = titles("");
  expect(all.slice(0, 6)).toEqual(["Planning · WO-2", "WO-4 Old", "WO-3 Webhooks", "P-1 Faster invoices", "P-2 Export button", "Logs"]);
  expect(all).toContain("Sync now");
  expect(all.some((t) => t.startsWith("Cancel"))).toBe(false);
  // No project yet: nothing that needs one.
  expect(titles("", "command", data({ projectId: null, works: [] }))).toEqual(["Add a project", "Quit"]);
});

test("a description matches by whole pieces, after every title", () => {
  expect(titles("export", "card")).toEqual(["P-2 Export button", "P-1 Faster invoices"]);
  expect(titles("invoices minute", "card")).toEqual(["P-1 Faster invoices"]);
  expect(titles("xprtmin", "card")).toEqual([]);
});

test("a description keeps its lines, with one blank row at most, and its matches marked", () => {
  const lines = described("\nFirst line\n \n\nthe needle here\n", "needle");
  expect(lines.map((l) => l.map((s) => s.text).join(""))).toEqual(["First line", "", "the needle here"]);
  expect(lines[2]!.find((s) => s.bold)?.text).toBe("needle");
});

test("knowledge is found by its text too, but isn't listed before you search", () => {
  const entry = { id: "k", title: "Seed first", body: "Run the seed before e2e.", summary: "", kind: "context", projectId: "p", updatedAt: 7, archived: false } as unknown as PaletteData["knowledge"]["entries"][number];
  const d = data({ knowledge: { entries: [entry], proposed: [] } });
  expect(titles("before e2e", null, d)).toEqual(["Seed first"]);
  expect(titles("", "knowledge", d)).toEqual(["Seed first"]);
  expect(titles("", null, d)).not.toContain("Seed first");
});
