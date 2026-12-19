// The pane formatter: reads a run's stream-json on stdin and prints it readably in its tmux pane.
//   bun packages/agent/src/format.ts < events.jsonl
const DIM = (s: string) => `\x1b[2m${s}\x1b[22m`;
const BOLD = (s: string) => `\x1b[1m${s}\x1b[22m`;
const GREEN = (s: string) => `\x1b[32m${s}\x1b[39m`;
const RED = (s: string) => `\x1b[31m${s}\x1b[39m`;
// Control characters from the model's text are shown, never run.
const safe = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "�");

const AMBER = (s: string) => `\x1b[33m${s}\x1b[39m`;

// `cardName`: a card's name for its id (the daemon's Log has them; the pane shows ids).
// `markText`: start each line of Claude's own text with TEXT_MARK, so a reader can draw it as Markdown (the TUI's Log).
export type FormatOptions = { cardName?: (id: string) => string | null; markText?: boolean };

// SGR 10 (the primary font): a no-op to a terminal, so a marked line still prints as it is.
export const TEXT_MARK = "\x1b[10m";

// Grouping's answer (the StructuredOutput call), as a reader wants it: each work with its cards and why, each card
// that needs information with the question, each ignored card with the reason.
function groupingAnswer(input: any, o: FormatOptions): string | null {
  if (!Array.isArray(input?.works) || !Array.isArray(input?.ignored) || !Array.isArray(input?.needs_human)) return null;
  const card = (id: unknown) => safe(o.cardName?.(String(id)) ?? String(id));
  const out: string[] = [BOLD(`Works (${input.works.length})`)];
  for (const w of input.works) {
    out.push(`  ${BOLD(safe(String(w.title ?? "")))}`);
    if (w.summary) out.push(`    ${safe(String(w.summary))}`);
    if (w.rationale) out.push(DIM(`    why: ${safe(String(w.rationale))}`));
    for (const c of w.cards ?? []) out.push(`    · ${card(c.id)}${c.part ? DIM(` (part: ${safe(String(c.part))})`) : ""}`);
  }
  if (!input.works.length) out.push(DIM("  none"));
  out.push("", BOLD(AMBER(`Needs info (${input.needs_human.length})`)));
  for (const n of input.needs_human) {
    for (const id of n.card_ids ?? []) out.push(`  · ${card(id)}`);
    out.push(`    ${AMBER("?")} ${safe(String(n.question ?? ""))}`);
  }
  out.push("", BOLD(`Ignored (${input.ignored.length})`));
  for (const i of input.ignored) out.push(`  · ${card(i.card_id)}`, DIM(`    ${safe(String(i.reason ?? ""))}`));
  return out.join("\n");
}

export function formatLine(line: string, o: FormatOptions = {}): string | null {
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
        if (c.type === "text" && c.text?.trim()) {
          const text = safe(c.text.trim());
          out.push(o.markText ? text.split("\n").map((l) => TEXT_MARK + l).join("\n") : text);
        }
        if (c.type === "tool_use" && c.name === "StructuredOutput") {
          out.push(groupingAnswer(c.input, o) ?? DIM(`▸ answer ${safe(JSON.stringify(c.input ?? {})).slice(0, 400)}`));
          continue;
        }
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
