// `claude -p` for factory's agent runs: the argv, and reading what a run left (its stream-json events and result).
// Flags checked against Claude Code 2.1.341's --help; behaviour notes in docs/BASIC.md.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ClaudeRun {
  claude: string;
  sessionId: string;
  // "default" (or empty) leaves the model to Claude Code.
  model: string;
  effort: string;
  systemPromptFile: string;
  // "" for no tools (work creation); otherwise a list such as "Read,Edit,Write,Glob,Grep,Bash".
  tools?: string;
  jsonSchema?: string;
  settingsFile?: string;
  addDirs?: string[];
  permissionMode?: "acceptEdits" | "default";
}

export function claudeArgs(r: ClaudeRun): string[] {
  return [
    r.claude,
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--session-id",
    r.sessionId,
    ...(r.model && r.model !== "default" ? ["--model", r.model] : []),
    ...(r.effort ? ["--effort", r.effort] : []),
    ...(r.tools !== undefined ? ["--tools", r.tools] : []),
    ...(r.jsonSchema ? ["--json-schema", r.jsonSchema] : []),
    ...(r.settingsFile ? ["--settings", r.settingsFile] : []),
    ...(r.permissionMode ? ["--permission-mode", r.permissionMode] : []),
    ...(r.addDirs ?? []).flatMap((d) => ["--add-dir", d]),
    // Your own ~/.claude settings, hooks and MCP servers stay out of unattended runs.
    "--setting-sources",
    "project,local",
    "--strict-mcp-config",
    "--append-system-prompt-file",
    r.systemPromptFile,
  ];
}

export interface RunResult {
  isError: boolean;
  text: string;
  structuredOutput: unknown;
  costUsd: number | null;
  tokens: Record<string, number> | null;
  sessionId: string | null;
  durationMs: number | null;
  // Bash commands Claude Code refused because they needed an approval.
  refused: string[];
}

const num = (x: unknown) => (typeof x === "number" ? x : undefined);

// The `result` line of a run's events.jsonl (the last one), or null when there is none.
export function readResult(dir: string): RunResult | null {
  const file = join(dir, "events.jsonl");
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let j: any;
    try {
      j = JSON.parse(lines[i]!);
    } catch {
      continue;
    }
    if (j?.type !== "result") continue;
    const u = j.usage ?? {};
    const tokens = Object.fromEntries(
      Object.entries({
        input: num(u.input_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens),
        output: num(u.output_tokens),
      }).filter(([, v]) => v !== undefined),
    ) as Record<string, number>;
    return {
      isError: !!j.is_error,
      text: typeof j.result === "string" ? j.result : "",
      structuredOutput: j.structured_output ?? null,
      costUsd: num(j.total_cost_usd) ?? null,
      tokens: Object.keys(tokens).length ? tokens : null,
      sessionId: typeof j.session_id === "string" ? j.session_id : null,
      durationMs: num(j.duration_ms) ?? null,
      refused: [
        ...new Set<string>(
          (Array.isArray(j.permission_denials) ? j.permission_denials : []).flatMap((d: any) => (d?.tool_name === "Bash" && typeof d.tool_input?.command === "string" ? [d.tool_input.command as string] : [])),
        ),
      ],
    };
  }
  return null;
}

// The Bash commands a run ran, in order, and whether each failed.
export function readCommands(dir: string): { command: string; failed: boolean }[] {
  const file = join(dir, "events.jsonl");
  if (!existsSync(file)) return [];
  const byId = new Map<string, { command: string; failed: boolean }>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const content = j?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (c?.type === "tool_use" && c.name === "Bash" && typeof c.input?.command === "string") byId.set(String(c.id), { command: c.input.command, failed: false });
      else if (c?.type === "tool_result" && c.is_error && byId.has(String(c.tool_use_id))) byId.get(String(c.tool_use_id))!.failed = true;
    }
  }
  return [...byId.values()];
}

// The exit code the run script wrote last, or null while it runs.
export function readExitCode(dir: string): number | null {
  const file = join(dir, "exit_code");
  if (!existsSync(file)) return null;
  const n = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(n) ? n : null;
}
