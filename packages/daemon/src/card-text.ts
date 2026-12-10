// A card as text for Claude: what the task asks, without the people on it (names aren't needed to do the work).
// From the ClickUp task the store keeps (raw_json).
const CAP = 8_000;

type Raw = {
  id?: string;
  custom_id?: string | null;
  name?: string;
  status?: { status?: string };
  list?: { name?: string };
  tags?: { name?: string }[];
  priority?: { priority?: string } | null;
  markdown_description?: string;
  text_content?: string;
  description?: string;
  subtasks?: { name?: string; status?: { status?: string } }[];
  checklists?: { name?: string; items?: { name?: string; resolved?: boolean }[] }[];
};

export function cardMarkdown(raw: Record<string, unknown>): string {
  const t = raw as Raw;
  const lines = [`# ${t.name ?? "(untitled)"}`, ""];
  const meta = [
    t.custom_id ? `Code: ${t.custom_id}` : null,
    t.status?.status ? `Status: ${t.status.status}` : null,
    t.list?.name ? `List: ${t.list.name}` : null,
    t.priority?.priority ? `Priority: ${t.priority.priority}` : null,
    t.tags?.length ? `Tags: ${t.tags.map((x) => x.name).filter(Boolean).join(", ")}` : null,
  ].filter(Boolean);
  if (meta.length) lines.push(...meta.map((m) => `- ${m}`), "");
  const body = (t.markdown_description || t.text_content || t.description || "").trim();
  lines.push("## Description", "", body || "_No description._");
  if (t.subtasks?.length) {
    lines.push("", "## Subtasks", "");
    for (const s of t.subtasks) lines.push(`- ${s.name ?? ""} (${s.status?.status ?? "-"})`);
  }
  for (const c of t.checklists ?? []) {
    lines.push("", `## Checklist: ${c.name ?? ""}`, "");
    for (const i of c.items ?? []) lines.push(`- [${i.resolved ? "x" : " "}] ${i.name ?? ""}`);
  }
  const text = lines.join("\n");
  return text.length > CAP ? `${text.slice(0, CAP)}\n\n_(cut at ${CAP} characters)_` : text;
}

// A card wrapped for a prompt. A closing tag inside the text is broken so it can't end the card early.
export const wrapCard = (id: string, customId: string | null, text: string) =>
  `<card id="${id}"${customId ? ` custom_id="${customId}"` : ""}>\n${text.replace(/<\/card/gi, "<\\/card")}\n</card>`;
