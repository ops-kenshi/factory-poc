// A ClickUp task (GET /task/:id with its subtasks and markdown description) as the TUI's card detail, as cards shows
// a card: its description, priority, list, assignees, dates, set custom fields, subtasks, checklists and images.
import { attachmentKey, type CardDetail } from "@factory/core";

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const ms = (v: unknown): number | null => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : null;
};

// A custom field's value as text, or null when it's unset. A dropdown's value is its option's id or its orderindex,
// depending on how old the field is, so both are looked up (as cards does).
export function fieldValue(field: Obj): string | null {
  const value = field.value;
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)) return null;
  const type = String(field.type ?? "");
  if (type === "drop_down" || type === "labels") {
    const options = arr(obj(field.type_config).options);
    const chosen = Array.isArray(value) ? value : [value];
    return chosen
      .map((v) => {
        const o = options.find((x) => x.id === v || (x.orderindex !== undefined && String(x.orderindex) === String(v)));
        return String(o?.name ?? o?.label ?? v);
      })
      .join(", ");
  }
  if (type === "users") return arr(value).map((u) => String(u.username ?? "?")).join(", ");
  if (type === "date") {
    const at = ms(value);
    return at ? new Date(at).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }) : null;
  }
  if (type === "checkbox") return value === true || value === "true" ? "yes" : null;
  if (typeof value === "object") return null;
  return String(value);
}

export function cardDetail(task: unknown): CardDetail {
  const t = obj(task);
  return {
    markdown: (str(t.markdown_description) ?? str(t.text_content) ?? str(t.description) ?? "").trim(),
    priority: str(obj(t.priority).priority),
    list: str(obj(t.list).name),
    assignees: arr(t.assignees).flatMap((a) => (str(a.username) ? [String(a.username)] : [])),
    startDate: ms(t.start_date),
    dueDate: ms(t.due_date),
    fields: arr(t.custom_fields).flatMap((f) => {
      const value = fieldValue(f);
      return value && str(f.name) ? [{ name: String(f.name).trim(), value }] : [];
    }),
    subtasks: arr(t.subtasks).map((s) => ({
      id: String(s.id ?? ""),
      name: String(s.name ?? ""),
      status: String(obj(s.status).status ?? ""),
      closed: obj(s.status).type === "closed" || obj(s.status).type === "done",
    })),
    checklists: arr(t.checklists).map((c) => ({
      name: String(c.name ?? ""),
      items: arr(c.items).map((i) => ({ name: String(i.name ?? ""), resolved: i.resolved === true })),
    })),
    images: arr(t.attachments)
      .filter((a) => IMAGE_EXTENSIONS.has(String(a.extension ?? "").toLowerCase()) && typeof a.url === "string")
      .map((a) => attachmentKey(String(a.url))),
  };
}
