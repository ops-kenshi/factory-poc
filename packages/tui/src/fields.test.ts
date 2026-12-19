import { expect, test } from "bun:test";
import type { Modals } from "@factory/tui-kit";
import { form, toggleField } from "./fields";

// A Modals whose pick returns the given answers in turn (null is esc), noting each title.
const scripted = (answers: unknown[]) => {
  const titles: string[] = [];
  const m = { pick: async (title: string) => (titles.push(title), answers.shift() ?? null) } as unknown as Modals;
  return { m, titles };
};

test("esc with nothing changed leaves the form at once", async () => {
  let on = false;
  const { m, titles } = scripted([null]);
  expect(await form(m, "Commands", [toggleField("Group", () => on, (v) => (on = v))], { done: "Save" })).toBe(false);
  expect(titles).toEqual(["Commands"]);
});

test("esc after a change asks: save keeps it, discard drops it, keep editing goes back to the form", async () => {
  let on = false;
  const field = () => [toggleField("Group", () => on, (v) => (on = v))];
  const saved = scripted([0, null, "done"]);
  expect(await form(saved.m, "Commands", field(), { done: "Save" })).toBe(true);
  expect(saved.titles).toEqual(["Commands", "Commands", "Save the changes?"]);

  on = false;
  expect(await form(scripted([0, null, "discard"]).m, "Commands", field(), { done: "Save" })).toBe(false);

  on = false;
  const back = scripted([0, null, "edit", -1]);
  expect(await form(back.m, "Commands", field(), { done: "Save" })).toBe(true);
  expect(back.titles).toEqual(["Commands", "Commands", "Save the changes?", "Commands"]);
});
