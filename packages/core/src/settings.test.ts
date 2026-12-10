import { expect, test } from "bun:test";
import { applySettingsPatch, defaultSettings, SettingsError } from "./settings.ts";

test("defaults fill every section", () => {
  const s = defaultSettings();
  expect(s.statuses["ready for ai"]).toBeNull();
  expect(s.sync.intervalMinutes).toBe(5);
  expect(s.models.planning).toEqual({ model: "default", effort: "medium" });
  expect(s.worktree.enabled).toBe(true);
});

test("a patch merges into its section and keeps the rest", () => {
  const s = applySettingsPatch(defaultSettings(), { worktree: { setup: "bun install" }, statuses: { complete: "done" } });
  expect(s.worktree).toMatchObject({ enabled: true, setup: "bun install" });
  expect(s.statuses).toMatchObject({ complete: "done", "ready for ai": null });
});

test("unknown sections and wrong types are refused", () => {
  expect(() => applySettingsPatch(defaultSettings(), { nope: {} })).toThrow(SettingsError);
  expect(() => applySettingsPatch(defaultSettings(), { sync: { intervalMinutes: -1 } })).toThrow(SettingsError);
  expect(() => applySettingsPatch(defaultSettings(), [])).toThrow(SettingsError);
});
