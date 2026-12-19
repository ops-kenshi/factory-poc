// A work's Phases tab: its phases in a sidebar, in the order they ran, and the selected one's log; j/k pick another.
import { expect, test } from "bun:test";
import { TEXT_MARK } from "@factory/agent";
import { type DaemonClient, defaultSettings, type MachineConfig } from "@factory/core";
import { BoxRenderable, type KeyEvent } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { Keys } from "@factory/tui-kit";
import { mountScreen } from "./screen.ts";

const run = (id: string, startedAt: number, outcome: string) => ({
  id, jobId: "", attempt: 1, outcome, exitCode: null, model: null, sessionId: null, continues: null, tmuxSession: `fc-${id}`,
  dir: "", costUsd: 0.5, tokens: null, error: null, startedAt, finishedAt: outcome === "running" ? null : startedAt + 60_000,
});
const job = (id: string, type: string, state: string, runs: ReturnType<typeof run>[]) => ({
  id, projectId: "p", workId: "w", type, state, payload: {}, attempts: runs.length, maxAttempts: 2, lastError: null, updatedAt: 1, createdAt: runs[0]?.startedAt ?? 1, runs,
});

async function open() {
  const t = await createTestRenderer({ width: 140, height: 30, kittyKeyboard: true });
  const now = Date.now();
  const work = {
    id: "w", projectId: "p", number: 1, title: "Show the export button", summary: "Both cards.", rationale: "", status: "active",
    waitingReason: null, cards: [], stages: [], branch: null, prUrl: null, cardChanged: false, createdAt: 1, updatedAt: 1, budget: { usd: null, cards: 0 }, deps: [],
  };
  const jobs = [
    job("j1", "planning", "succeeded", [run("r1", now - 400_000, "succeeded")]),
    job("j2", "development", "failed", [run("r2", now - 300_000, "failed")]),
    job("j3", "learn", "succeeded", [run("r3", now - 200_000, "succeeded")]),
    job("j4", "planning", "leased", [run("r4", now - 100_000, "running")]),
  ];
  const answers: Record<string, unknown> = {
    "/projects": [{ id: "p", name: "demo", repoPath: "/demo" }],
    "/projects/p/settings": defaultSettings(),
    "/projects/p/works": [work],
    "/works/w": { work, jobs, artifacts: [] },
    "/runs/r4/log": { lines: [`${TEXT_MARK}## Second plan`, `${TEXT_MARK}Keep the **old** route.`] },
    "/runs/r3/log": { lines: [`${TEXT_MARK}Learned that the tests need a database.`] },
    "/runs/r3/learned": {
      changes: [{ action: "add", state: "applied", after: { kind: "context", title: "Tests need a database", body: "" } }],
      confirmed: [{ title: "Run tests from backend/" }],
    },
    "/runs/r2/log": { lines: Array.from({ length: 80 }, (_, i) => `line ${i + 1}`) },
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
    await Bun.sleep(30);
    for (let i = 0; i < 3; i++) await t.renderOnce();
    return t.captureCharFrame();
  };
  await Bun.sleep(100);
  return { press, end: () => (screen.unmount(), t.renderer.destroy()) };
}

test("the Phases tab lists the phases as they ran, then what's to come, and shows the newest's log", async () => {
  const s = await open();
  const f = await s.press("3", "]", "RETURN", ">");
  expect(f).toContain("Phases");
  const rows = f.split("\n");
  const at = (name: string, from = 0) => rows.findIndex((l, i) => i >= from && l.includes(name));
  // In order: Planning ✓, Development ✗, Learning ✓, Planning (running), then the stages to come, dim ○.
  const first = at("✓ Planning");
  expect(first).toBeGreaterThan(-1);
  expect(at("✗ Development")).toBe(first + 1);
  expect(at("✓ Learning")).toBe(first + 2);
  expect(rows[first + 3]).toMatch(/[|/\-\\] Planning/);
  expect(at("○ Development")).toBe(first + 4);
  expect(at("○ Testing")).toBe(first + 5);
  expect(at("○ Delivery")).toBe(first + 6);
  // The running one's log, as Markdown.
  expect(f).toContain("Second plan");
  expect(f).toContain("Keep the old route.");
  expect(f).not.toContain("**old**");
  s.end();
});

test("j/k pick another phase that has run, and show its log", async () => {
  const s = await open();
  await s.press("3", "]", "RETURN", ">");
  let f = await s.press("k");
  expect(f).toContain("Learned that the tests need a database.");
  expect(f).toContain("Learning · attempt 1");
  // What it learned follows its log.
  f = await s.press();
  expect(f).toMatch(/added +context · Tests need/);
  expect(f).toMatch(/confirmed +Run tests from backend\//);
  // Past the newest, the future ones aren't picked: it stays on the running one.
  f = await s.press("j", "j", "j");
  expect(f).toContain("Second plan");
  s.end();
});

test("enter focuses the log: j/k, gg and G scroll it, and h goes back to the phases", async () => {
  const s = await open();
  await s.press("3", "]", "RETURN", ">");
  // Development's long log, from its end.
  let f = await s.press("k", "k");
  expect(f).toContain("line 80");
  f = await s.press("RETURN");
  expect(f).toContain("phases");
  f = await s.press("g", "g");
  expect(f).toContain("line 1\u0020");
  expect(f).not.toContain("line 80");
  f = await s.press("j");
  expect(f).not.toMatch(/line 1 /);
  f = await s.press("G");
  expect(f).toContain("line 80");
  // Still Development's log: j/k scrolled it rather than pick another phase.
  expect(f).toContain("Development · attempt 1");
  f = await s.press("h", "j");
  expect(f).toContain("Learning · attempt 1");
  s.end();
});
