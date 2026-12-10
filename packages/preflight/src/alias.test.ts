import { afterEach, expect, test } from "bun:test";
import { readConfigFile } from "@factory/core";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aliasError, aliasStatus, installAlias } from "./alias.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

// A fake ~/.local/bin (on PATH) and ~/.config/factory.
function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "factory-alias-"));
  dirs.push(dir);
  const bin = join(dir, "bin");
  return { FACTORY_BIN_DIR: bin, FACTORY_CONFIG_DIR: join(dir, "config"), FACTORY_HOME: join(dir, "home"), PATH: bin, dir };
}
const install = (alias: string, env: ReturnType<typeof tempEnv>, force = false) =>
  installAlias(alias, { env, repo: "/src/factory", bun: "/opt/homebrew/bin/bun", force });

test("installs an executable shim and records the alias and checkout", () => {
  const env = tempEnv();
  const r = install("factory", env);
  expect(r.onPath).toBe(true);
  expect(statSync(r.path).mode & 0o111).toBeTruthy();
  expect(readFileSync(r.path, "utf8")).toContain(`exec '/opt/homebrew/bin/bun' '/src/factory/packages/tui/src/main.ts' "$@"`);
  expect(readConfigFile(env)).toMatchObject({ alias: "factory", repo: "/src/factory" });
  expect(aliasStatus(env, "/src/factory")).toMatchObject({ installed: true, target: "/src/factory", pointsHere: true });
  expect(aliasStatus(env, "/elsewhere").pointsHere).toBe(false);
});

test("renaming removes the old shim", () => {
  const env = tempEnv();
  install("factory", env);
  const r = install("fac", env);
  expect(r.removed).toBe(join(env.FACTORY_BIN_DIR, "factory"));
  expect(existsSync(join(env.FACTORY_BIN_DIR, "factory"))).toBe(false);
  expect(readConfigFile(env).alias).toBe("fac");
});

test("refuses bad names, files it didn't write, and other commands' names", () => {
  const env = tempEnv();
  expect(aliasError("Factory")).not.toBeNull();
  expect(aliasError("my factory")).not.toBeNull();
  expect(aliasError("fac-2")).toBeNull();
  expect(() => install("../x", env)).toThrow();

  mkdirSync(env.FACTORY_BIN_DIR, { recursive: true });
  writeFileSync(join(env.FACTORY_BIN_DIR, "mine"), "#!/bin/sh\necho mine\n");
  chmodSync(join(env.FACTORY_BIN_DIR, "mine"), 0o755);
  expect(() => install("mine", env)).toThrow(/isn't factory's/);

  const other = join(env.dir, "other");
  mkdirSync(other);
  writeFileSync(join(other, "taken"), "#!/bin/sh\n");
  chmodSync(join(other, "taken"), 0o755);
  const withOther = { ...env, PATH: `${env.FACTORY_BIN_DIR}:${other}` };
  expect(() => install("taken", withOther)).toThrow(/already a command/);
  expect(install("taken", withOther, true).path).toBe(join(env.FACTORY_BIN_DIR, "taken"));
});
