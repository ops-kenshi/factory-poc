// `r` on a work that stopped because its commands weren't allowed: which to allow, then the retry.
import { expect, test } from "bun:test";
import { type DaemonClient, defaultSettings, type MachineConfig } from "@factory/core";
import { BoxRenderable, type KeyEvent } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { CHORD_MS, Keys } from "@factory/tui-kit";
import { mountScreen } from "./screen.ts";

async function open() {
  const t = await createTestRenderer({ width: 130, height: 34, kittyKeyboard: true });
  const work = { id: "w", projectId: "p", number: 1, title: "Commit the lockfile", summary: "", rationale: "", status: "waiting", waitingReason: "Development failed: It changed nothing", cards: [], stages: [], branch: null, prUrl: null, cardChanged: false, createdAt: 1, updatedAt: 1, budget: { usd: null, cards: 0 } };
  const job = { id: "j", projectId: "p", workId: "w", type: "development", state: "failed", payload: {}, attempts: 1, maxAttempts: 2, lastError: "x", updatedAt: 1, createdAt: 1, runs: [] };
  const settings = { ...defaultSettings(), agent: { ...defaultSettings().agent, allowBash: ["Bash(just lint)"] } };
  const answers: Record<string, unknown> = {
    "/projects": [{ id: "p", name: "demo", repoPath: "/demo" }],
    "/projects/p/settings": settings,
    "/projects/p/works": [work],
    "/works/w": { work, jobs: [job], artifacts: [] },
    "/jobs/j/refused": [{ label: "npm install …", rules: ["Bash(npm install)", "Bash(npm install *)"] }, { label: "npm --version", rules: ["Bash(npm --version)"] }],
  };
  const sent: [string, unknown][] = [];
  const send = async (path: string, body?: unknown) => (sent.push([path, body]), {});
  const client = { get: async (path: string) => answers[path.split("?")[0]!] ?? [], post: send, patch: send, follow: () => {} } as unknown as DaemonClient;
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
      // g alone waits out the gg chord.
      await Bun.sleep(k === "g" ? CHORD_MS + 50 : 15);
    }
    for (let i = 0; i < 3; i++) await t.renderOnce();
    return t.captureCharFrame();
  };
  await Bun.sleep(50);
  await press("3");
  for (let i = 0; i < 6 && !(await press()).includes("▶") && !(await press()).includes("WO-1"); i++) await press("]");
  return { press, sent, end: () => (screen.unmount(), t.renderer.destroy()) };
}

test("only what you choose is allowed, after the rules are shown whole, and then it's retried", async () => {
  const s = await open();
  let f = await s.press("g");
  expect(f).toContain("Allow these commands?");
  expect(f).toContain("0 chosen");
  f = await s.press(" ", "RETURN");
  expect(f).toContain("Bash(npm install *)");
  expect(f).not.toContain("npm --version");
  expect(s.sent).toEqual([]);
  // "Not now" is where the cursor starts.
  await s.press("k", "RETURN");
  expect(s.sent).toEqual([
    ["/projects/p/settings", { agent: { allowBash: ["Bash(just lint)", "Bash(npm install)", "Bash(npm install *)"] } }],
    ["/works/w/retry", undefined],
  ]);
  s.end();
});

test("esc backs out of the retry; choosing none retries as it is", async () => {
  const s = await open();
  await s.press("g", "ESCAPE");
  await Bun.sleep(80);
  expect(s.sent).toEqual([]);
  await s.press("g", "RETURN");
  expect(s.sent).toEqual([["/works/w/retry", undefined]]);
  s.end();
});

test("P plans a stuck work again, with a note; esc backs out", async () => {
  const s = await open();
  expect(await s.press("P")).toContain("Plan WO-1 again");
  await s.press("ESCAPE");
  expect(s.sent).toEqual([]);
  await s.press("P", "h", "i", "RETURN");
  expect(s.sent).toEqual([["/works/w/replan", { note: "hi" }]]);
  s.end();
});
