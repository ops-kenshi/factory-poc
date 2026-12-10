import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeArgs, readExitCode, readResult } from "./claude.ts";
import { formatLine } from "./format.ts";
import { shq, writeRunScript } from "./run-script.ts";
import { attachArgv, sessionName } from "./tmux.ts";

const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "factory-agent-"));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

test("claudeArgs: no --model for default, tools and schema when given, user settings kept out", () => {
  const a = claudeArgs({ claude: "/bin/claude", sessionId: "s", model: "default", effort: "low", systemPromptFile: "/r/system.md", tools: "", jsonSchema: "{}" });
  expect(a).not.toContain("--model");
  expect(a.slice(a.indexOf("--tools"), a.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
  expect(a).toContain("--strict-mcp-config");
  expect(a.slice(a.indexOf("--setting-sources"), a.indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", "project,local"]);
  expect(claudeArgs({ claude: "c", sessionId: "s", model: "opus", effort: "", systemPromptFile: "f" })).toContain("opus");
});

test("readResult takes the last result line; readExitCode waits for the file", () => {
  const d = dir();
  expect(readResult(d)).toBeNull();
  expect(readExitCode(d)).toBeNull();
  writeFileSync(
    join(d, "events.jsonl"),
    [
      JSON.stringify({ type: "system", subtype: "init" }),
      "not json",
      JSON.stringify({ type: "result", is_error: false, result: "ok", structured_output: { a: 1 }, total_cost_usd: 0.5, usage: { input_tokens: 3, output_tokens: 4 }, session_id: "x" }),
    ].join("\n"),
  );
  writeFileSync(join(d, "exit_code"), "0\n");
  expect(readResult(d)).toMatchObject({ isError: false, structuredOutput: { a: 1 }, costUsd: 0.5, tokens: { input: 3, output: 4 }, sessionId: "x" });
  expect(readExitCode(d)).toBe(0);
});

test("the run script quotes everything, scrubs tokens, and is valid sh", () => {
  const d = dir();
  const file = writeRunScript({ dir: d, cwd: "/work/it's here", argv: ["claude", "-p", "--tools", ""], bun: "/bin/bun", path: "/usr/bin", title: "t" });
  const text = readFileSync(file, "utf8");
  expect(text).toContain(`cd ${shq("/work/it's here")}`);
  expect(text).toContain("unset GH_TOKEN GITHUB_TOKEN");
  expect(text).toContain("'claude' '-p' '--tools' ''");
  expect(Bun.spawnSync(["sh", "-n", file]).exitCode).toBe(0);
});

test("the pane formatter shows text, tool calls and the result; control characters are neutralised", () => {
  expect(formatLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi\u001b[2J" }, { type: "tool_use", name: "Read", input: { file_path: "a.ts" } }] } }))).toContain("hi�[2J");
  expect(formatLine(JSON.stringify({ type: "result", is_error: true }))).toContain("failed");
  expect(formatLine(JSON.stringify({ type: "user" }))).toBeNull();
});

test("tmux names and the attach argv", () => {
  expect(sessionName("fc-my.app:x y")).toBe("fc-my-app-x-y");
  expect(attachArgv("/bin/tmux", "s").slice(0, 3)).toEqual(["env", "-u", "TMUX"]);
});

test("grouping's answer is shown in full: works with their cards and why, questions, ignored cards with reasons", () => {
  const input = {
    version: 1,
    works: [{ key: "w1", title: "Add SSO", summary: "Adds it.", rationale: "One card.", cards: [{ id: "a", part: null }] }],
    needs_human: [{ card_ids: ["b"], question: "Which page?" }],
    ignored: [{ card_id: "c", reason: "A meeting note." }],
  };
  const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "StructuredOutput", input }] } });
  const out = formatLine(line, { cardName: (id) => ({ a: "PROJ-1 Login", b: "PROJ-2 Speed" })[id] ?? null })!.replace(/\x1b\[[0-9;]*m/g, "");
  expect(out).toContain("Works (1)");
  expect(out).toContain("why: One card.");
  expect(out).toContain("· PROJ-1 Login");
  expect(out).toContain("· PROJ-2 Speed\n    ? Which page?");
  // No name known: the id.
  expect(out).toContain("· c\n    A meeting note.");
});
