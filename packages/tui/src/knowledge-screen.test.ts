import { expect, test } from "bun:test";
import type { DaemonClient, KnowledgeChange, KnowledgeContent, KnowledgeList, MachineConfig } from "@factory/core";
import { keymap, Keys } from "@factory/tui-kit";
import { BoxRenderable, type KeyEvent } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { entryFile, readEntryFile } from "./knowledge-edit.ts";
import { mountKnowledge } from "./knowledge-screen.ts";

const content = (o: Partial<KnowledgeContent> = {}): KnowledgeContent => ({ kind: "context", title: "Seed first", summary: "Before e2e.", body: "Run just seed.", jobs: [], pinned: false, archived: false, ...o });
const entry = (id: string, projectId: string | null, o: Partial<KnowledgeList["entries"][number]> = {}): KnowledgeList["entries"][number] => ({
  ...content(), id, projectId, createdBy: "learn", seen: 0, createdAt: 1, updatedAt: 1, reviewedAt: null, usage: { given: 3, called: 0, lastGivenAt: 1 }, ...o,
});
const change = (seq: number, o: Partial<KnowledgeChange> = {}): KnowledgeChange => ({
  seq, id: `c${seq}`, entryId: "e", projectId: "p", action: "add", actor: "learn", reason: "It failed without.", before: null, after: content(), state: "applied", workId: null, runId: null, at: 1, ...o,
});

async function open(list: KnowledgeList, o: { changes?: KnowledgeChange[]; settings?: unknown; edit?: (text: string) => string; height?: number } = {}) {
  const t = await createTestRenderer({ width: 120, height: o.height ?? 30, kittyKeyboard: true });
  const calls: [string, string, unknown][] = [];
  const answers: Record<string, unknown> = {
    "/projects": [{ id: "p", name: "demo-shop", repoPath: "/demo" }],
    "/knowledge?project=p": list,
    "/knowledge/changes?scope=p&limit=500": o.changes ?? [],
    ...(o.settings ? { "/projects/p/settings": o.settings } : {}),
    "/knowledge/restore/plan": [{ entryId: "e", from: content(), to: content({ archived: true }) }],
  };
  const sent = (method: string) => async (path: string, body?: unknown) => {
    calls.push([method, path, body]);
    return answers[path] ?? {};
  };
  const client = { get: async (path: string) => answers[path] ?? [], post: sent("POST"), patch: sent("PATCH"), follow: () => {} } as unknown as DaemonClient;
  const parent = new BoxRenderable(t.renderer, { width: "100%", height: "100%" });
  t.renderer.root.add(parent);
  const screen = mountKnowledge({ renderer: t.renderer, client, config: {} as MachineConfig, parent, session: { projectId: null }, cwd: "/", quit: () => {} }, { edit: o.edit });
  // As the shell sends them.
  const pressed = new Keys((id) => screen.act(id));
  t.renderer.keyInput.on("keypress", (k: KeyEvent) => {
    const id = screen.busy?.() ? null : pressed.press("knowledge", k);
    if (id === "waiting") return;
    if (id) screen.act(id);
    else screen.key?.(k);
  });
  const press = async (...ks: string[]) => {
    for (const k of ks) {
      t.mockInput.pressKey(k, { shift: /^[A-Z]$/.test(k) });
      await Bun.sleep(8);
    }
    for (let i = 0; i < 3; i++) await t.renderOnce();
    return t.captureCharFrame();
  };
  // What it shows comes in before the screen is first laid out, as it can at start.
  await Bun.sleep(20);
  return { press, calls, end: () => (screen.unmount(), t.renderer.destroy()) };
}

test("the tabs split the entries, and the detail shows where one is used", async () => {
  const s = await open({
    entries: [entry("a", "p"), entry("g", null, { title: "Everywhere" }), entry("l", null, { title: "No Windows", kind: "limitation", seen: 2 }), entry("preset:planning", null, { title: "Rules", preset: true, pinned: true })],
    proposed: [],
  });
  let f = await s.press();
  expect(f).toContain("Seed first");
  expect(f).toContain("given to 3 runs");
  expect(f).not.toContain("Everywhere");
  f = await s.press("]");
  expect(f).toContain("Everywhere");
  expect(f).toContain("preset");
  expect(f).toContain("History · global");
  // A preset is read-only.
  f = await s.press("j", "x");
  expect(f).toContain("a preset is changed in factory's repo");
  f = await s.press("]", "]");
  expect(f).toContain("No Windows");
  expect(f).toContain("seen 3x");
  expect(s.calls).toEqual([]);
  s.end();
});

test("a long script can be approved only once its end has been on screen", async () => {
  const body = `#!/bin/sh\n${Array.from({ length: 60 }, (_, i) => `echo ${i}`).join("\n")}\nrm -r ./out`;
  const s = await open({ entries: [], proposed: [change(1, { state: "proposed", after: content({ kind: "script", title: "clean.sh", body }) })] });
  let f = await s.press("]", "]");
  expect(f).toContain("clean.sh");
  expect(f).toContain("agents can run this on your machine");
  expect(f).not.toContain("rm -r ./out");
  f = await s.press("A");
  expect(f).toContain("read it to the end first");
  f = await s.press("G", ...Array(20).fill("J"));
  for (let i = 0; i < 4 && !f.includes("rm -r ./out"); i++) f = await s.press(...Array(20).fill("J"));
  expect(f).toContain("rm -r ./out");
  f = await s.press("A");
  expect(f).toContain("Approve “clean.sh”?");
  // "Not now" is where the cursor starts.
  await s.press("k", "RETURN");
  expect(s.calls).toEqual([["POST", "/knowledge/changes/c1/approve", undefined]]);
  s.end();
});

test("the history goes back to a point, after showing what that does", async () => {
  const s = await open({ entries: [entry("a", "p")], proposed: [] }, { changes: [change(5), change(4, { actor: "user", after: content({ kind: "setting", title: "worktree.setup", body: "make" }), action: "edit", before: content({ kind: "setting", title: "worktree.setup", body: "" }) })] });
  let f = await s.press("3", "j");
  expect(f).toContain("you changed setting worktree.setup");
  f = await s.press("r");
  expect(f).toContain("Back to here?");
  expect(f).toMatch(/archive +Seed first/);
  await s.press("k", "RETURN");
  expect(s.calls.map(([, path, body]) => [path, body])).toEqual([["/knowledge/restore/plan", { scope: "p", seq: 4 }], ["/knowledge/restore", { scope: "p", seq: 4 }]]);
  s.end();
});

test("an entry is edited as a file; what can't be read is asked about, not sent", async () => {
  const texts: string[] = [];
  const s = await open({ entries: [entry("a", "p")], proposed: [] }, { edit: (t) => (texts.push(t), texts.length === 1 ? t.replace("steps: ", "steps: nope") : t.replace("steps: nope", "steps: testing")) });
  const f = await s.press("e");
  expect(f).toContain("“nope” isn't a step");
  expect(s.calls).toEqual([]);
  await s.press("RETURN");
  expect(s.calls).toEqual([["PATCH", "/knowledge/a", { title: "Seed first", summary: "Before e2e.", body: "Run just seed.", jobs: ["testing"] }]]);
  s.end();
  expect(keymap.hint("knowledge.edit")).toBe("e");
});

test("an entry's file reads back as it was written", () => {
  const e = { title: "T: with a colon", summary: "", body: "line\n---\nafter", jobs: ["testing" as const] };
  expect(readEntryFile(entryFile(e))).toEqual(e);
  expect(readEntryFile("title: x")).toContain("--- line");
});

test("a setting learning changed is in the Project tab, saying whether it's still in effect", async () => {
  const learned = (seq: number, value: string) =>
    change(seq, { entryId: "setting:agent.testCommand", action: "edit", before: content({ kind: "setting", title: "agent.testCommand", summary: "", body: "pytest" }), after: content({ kind: "setting", title: "agent.testCommand", summary: "", body: value }), workId: null });
  const changes = [learned(2, ""), learned(1, "pytest -x"), change(3, { state: "rejected", entryId: "setting:worktree.setup", after: content({ kind: "setting", title: "worktree.setup", body: "make" }) })];
  let s = await open({ entries: [], proposed: [] }, { changes, settings: { agent: { testCommand: "" } } });
  let f = await s.press();
  expect(f).not.toContain("Nothing learned here yet");
  expect(f).toContain("agent.testCommand = (empty)");
  expect(f).toMatch(/agent\.testCommand = \(empty\) +setting/);
  // Only the newest change of a setting, and never a turned-down one.
  expect(f).not.toContain("agent.testCommand = pytest -x");
  expect(f).not.toContain("worktree.setup =");
  expect(f).toMatch(/Now +in effect/);
  expect(f).toContain("It failed without.");
  s.end();

  s = await open({ entries: [], proposed: [] }, { changes, settings: { agent: { testCommand: "bun test" } } });
  f = await s.press();
  expect(f).toMatch(/agent\.testCommand = \(empty\) +changed since +–/);
  expect(f).toContain("changed since: it has another value");
  // Global has no settings.
  f = await s.press("]");
  expect(f).not.toContain("agent.testCommand =");
  s.end();
});

test("each entry has a pill for every step whose agents get it, at the right", async () => {
  const s = await open({
    entries: [
      entry("a", "p", { title: "Seed first", jobs: ["learn"] }),
      entry("b", "p", { title: "Clean script", kind: "script", jobs: [] }),
      entry("c", "p", { title: "Old note", archived: true }),
    ],
    proposed: [],
  });
  const f = await s.press();
  // The list's row: the left panel only.
  const row = (t: string) => f.split("\n").map((l) => l.slice(0, 60)).find((l) => l.includes(t)) ?? "";
  expect(row("Seed first")).toMatch(/Learning.*•/);
  expect(row("Seed first")).not.toContain("Planning");
  expect(row("Clean script")).toMatch(/Development.*Testing.*•/);
  expect(row("Old note")).toContain("–");
  expect(row("Old note")).not.toMatch(/Planning|Testing/);
  expect(f).toContain("Steps     Learning");
  s.end();
});
