import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PORT, loadConfig, paths, readConfigFile, writeConfigFile } from "./config.ts";

const dirs: string[] = [];
const tempHome = () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-config-"));
  dirs.push(dir);
  return join(dir, "home");
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

test("writeConfigFile creates the home dir and merges keys", () => {
  const home = tempHome();
  writeConfigFile(home, { port: 9000 });
  writeConfigFile(home, { tokenSource: "factory-keychain" });
  expect(readConfigFile(home)).toEqual({ port: 9000, tokenSource: "factory-keychain" });
  expect(statSync(home).mode & 0o777).toBe(0o700);
});

test("loadConfig defaults, reads config.json, and lets FACTORY_* override", () => {
  const home = tempHome();
  expect(loadConfig({ FACTORY_HOME: home })).toMatchObject({ home, port: DEFAULT_PORT, tokenSource: "cards-keychain" });
  writeConfigFile(home, { port: 9000 });
  expect(loadConfig({ FACTORY_HOME: home }).port).toBe(9000);
  expect(loadConfig({ FACTORY_HOME: home, FACTORY_PORT: "9100" }).port).toBe(9100);
});

test("loadConfig refuses a token source that no longer exists", () => {
  const home = tempHome();
  writeConfigFile(home, {});
  writeFileSync(paths(home).config, JSON.stringify({ tokenSource: "env" }));
  expect(() => loadConfig({ FACTORY_HOME: home })).toThrow(/tokenSource/);
});
