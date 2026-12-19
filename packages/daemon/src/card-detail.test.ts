// A ClickUp task as the TUI's card detail.
import { expect, test } from "bun:test";
import { cardDetail, fieldValue } from "./card-detail.ts";

test("a task gives its description as Markdown, what it's filed as, its set fields, subtasks, checklists and images", () => {
  const d = cardDetail({
    markdown_description: "  **Do** it  ",
    description: "Do it",
    priority: { priority: "high" },
    list: { id: "L", name: "Sprint 4" },
    assignees: [{ username: "Sam" }, { id: 2 }],
    due_date: "1766000000000",
    start_date: null,
    custom_fields: [
      { name: " Points ", type: "number", value: 3 },
      { name: "Unset", type: "short_text" },
      { name: "Area", type: "drop_down", value: 1, type_config: { options: [{ id: "x", name: "Web", orderindex: 0 }, { id: "y", name: "API", orderindex: 1 }] } },
      { name: "Kinds", type: "labels", value: ["x"], type_config: { options: [{ id: "x", label: "Bug" }] } },
    ],
    subtasks: [{ id: "s", name: "Fix", status: { status: "complete", type: "closed" } }, { id: "t", name: "Test", status: { status: "to do", type: "open" } }],
    checklists: [{ name: "QA", items: [{ name: "mobile", resolved: true }, { name: "desktop" }] }],
    attachments: [
      { url: "https://t1.p.clickup-attachments.com/t1/att9/shot.png", extension: "PNG" },
      { url: "https://t1.p.clickup-attachments.com/t1/att5/notes.pdf", extension: "pdf" },
    ],
  });
  expect(d).toEqual({
    markdown: "**Do** it",
    priority: "high",
    list: "Sprint 4",
    assignees: ["Sam"],
    startDate: null,
    dueDate: 1766000000000,
    fields: [
      { name: "Points", value: "3" },
      { name: "Area", value: "API" },
      { name: "Kinds", value: "Bug" },
    ],
    subtasks: [
      { id: "s", name: "Fix", status: "complete", closed: true },
      { id: "t", name: "Test", status: "to do", closed: false },
    ],
    checklists: [{ name: "QA", items: [{ name: "mobile", resolved: true }, { name: "desktop", resolved: false }] }],
    images: ["att9"],
  });
});

test("without a markdown description the plain text is used; a task that isn't shaped as expected gives an empty detail", () => {
  expect(cardDetail({ text_content: "plain", description: "other" }).markdown).toBe("plain");
  expect(cardDetail(null)).toEqual({ markdown: "", priority: null, list: null, assignees: [], startDate: null, dueDate: null, fields: [], subtasks: [], checklists: [], images: [] });
});

test("a custom field's value as text: people by name, a ticked box, and nothing for an empty one", () => {
  expect(fieldValue({ type: "users", value: [{ username: "Sam" }, { username: "Dana" }] })).toBe("Sam, Dana");
  expect(fieldValue({ type: "checkbox", value: true })).toBe("yes");
  expect(fieldValue({ type: "checkbox", value: false })).toBeNull();
  expect(fieldValue({ type: "text", value: [] })).toBeNull();
  expect(fieldValue({ type: "location", value: { lat: 1 } })).toBeNull();
});
