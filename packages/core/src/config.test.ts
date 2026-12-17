import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configPath, DEFAULT_ALIAS, DEFAULT_PORT, loadConfig, readConfigFile, writeConfigFile } from "./config.ts";

const dirs: string[] = [];
const tempEnv = () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-config-"));
  dirs.push(dir);
  return { FACTORY_CONFIG_DIR: join(dir, "config"), FACTORY_HOME: join(dir, "home") };
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

test("writeConfigFile creates the config dir and merges keys", () => {
  const env = tempEnv();
  writeConfigFile({ port: 9000 }, env);
  writeConfigFile({ alias: "fac" }, env);
  expect(readConfigFile(env)).toEqual({ port: 9000, alias: "fac" });
  expect(statSync(env.FACTORY_CONFIG_DIR).mode & 0o777).toBe(0o700);
});

test("the TUI's keys are saved beside the rest", () => {
  const env = tempEnv();
  writeConfigFile({ port: 9000 }, env);
  writeConfigFile({ keys: { "factory.sync": ["S"] } }, env);
  expect(readConfigFile(env)).toEqual({ port: 9000, keys: { "factory.sync": ["S"] } });
  expect(loadConfig(env).port).toBe(9000);
});

test("loadConfig defaults, reads config.json, and lets FACTORY_* override", () => {
  const env = tempEnv();
  expect(loadConfig(env)).toMatchObject({ home: env.FACTORY_HOME, alias: DEFAULT_ALIAS, repo: null, port: DEFAULT_PORT, tokenSource: "cards-keychain" });
  writeConfigFile({ port: 9000, repo: "/src/factory" }, env);
  expect(loadConfig(env)).toMatchObject({ port: 9000, repo: "/src/factory" });
  expect(loadConfig({ ...env, FACTORY_PORT: "9100" }).port).toBe(9100);
});

test("loadConfig moves an old <home>/config.json into the config dir once", () => {
  const env = tempEnv();
  mkdirSync(env.FACTORY_HOME, { recursive: true });
  writeFileSync(join(env.FACTORY_HOME, "config.json"), JSON.stringify({ tokenSource: "factory-keychain" }));
  expect(loadConfig(env).tokenSource).toBe("factory-keychain");
  expect(existsSync(join(env.FACTORY_HOME, "config.json"))).toBe(false);
  expect(existsSync(configPath(env))).toBe(true);
});

test("loadConfig refuses a token source that no longer exists", () => {
  const env = tempEnv();
  writeConfigFile({}, env);
  writeFileSync(configPath(env), JSON.stringify({ tokenSource: "env" }));
  expect(() => loadConfig(env)).toThrow(/tokenSource/);
});
