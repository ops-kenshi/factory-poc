// The pane formatter: reads a run's stream-json on stdin and prints it readably in its tmux pane.
//   bun packages/agent/src/format.ts < events.jsonl
const DIM = (s: string) => `\x1b[2m${s}\x1b[22m`;
const BOLD = (s: string) => `\x1b[1m${s}\x1b[22m`;
const GREEN = (s: string) => `\x1b[32m${s}\x1b[39m`;
const RED = (s: string) => `\x1b[31m${s}\x1b[39m`;
// Control characters from the model's text are shown, never run.
const safe = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "�");

export function formatLine(line: string): string | null {
  let j: any;
  try {
    j = JSON.parse(line);
  } catch {
    return line.trim() ? DIM(safe(line)) : null;
  }
  switch (j.type) {
    case "system":
      return j.subtype === "init" ? DIM(`● ${j.model ?? "claude"} · session ${j.session_id ?? "?"}`) : null;
    case "assistant": {
      const out: string[] = [];
      for (const c of j.message?.content ?? []) {
        if (c.type === "text" && c.text?.trim()) out.push(safe(c.text.trim()));
        if (c.type === "tool_use") {
          const arg = c.input?.file_path ?? c.input?.command ?? c.input?.pattern ?? c.input?.path ?? "";
          out.push(DIM(`▸ ${c.name}${arg ? ` ${safe(String(arg)).slice(0, 160)}` : ""}`));
        }
      }
      return out.length ? out.join("\n") : null;
    }
    case "result": {
      const cost = typeof j.total_cost_usd === "number" ? ` · $${j.total_cost_usd.toFixed(3)}` : "";
      const secs = typeof j.duration_ms === "number" ? ` · ${(j.duration_ms / 1000).toFixed(0)}s` : "";
      return `\n${j.is_error ? RED(BOLD("✗ failed")) : GREEN(BOLD("✓ done"))}${DIM(`${secs}${cost}`)}`;
    }
    default:
      return null;
  }
}

if (import.meta.main) {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const out = formatLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      if (out) console.log(`${out}\n`);
    }
  }
  if (buf.trim()) {
    const out = formatLine(buf);
    if (out) console.log(out);
  }
}
