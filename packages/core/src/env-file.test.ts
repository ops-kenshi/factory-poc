import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv, readEnvFile, writeEnvVar } from "./env-file.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "factory-env-")), ".env");

test("parseEnv reads keys, drops quotes and skips comments", () => {
  expect(parseEnv(`# c\nA=1\nexport B="two words"\nC='x'\n\nnot a line\n`)).toEqual({ A: "1", B: "two words", C: "x" });
});

test("writeEnvVar creates the file with mode 600", () => {
  const f = file();
  writeEnvVar(f, "CLAUDE_TOKEN", "abc");
  expect(readFileSync(f, "utf8")).toBe("CLAUDE_TOKEN=abc\n");
  expect(statSync(f).mode & 0o777).toBe(0o600);
});

test("writeEnvVar replaces the key and keeps the other lines", () => {
  const f = file();
  writeFileSync(f, "# keep\nA=1\nCLAUDE_TOKEN=old\nB=2\n\n");
  writeEnvVar(f, "CLAUDE_TOKEN", "new");
  expect(readFileSync(f, "utf8")).toBe("# keep\nA=1\nCLAUDE_TOKEN=new\nB=2\n");
  expect(readEnvFile(f)).toEqual({ A: "1", CLAUDE_TOKEN: "new", B: "2" });
});

test("writeEnvVar refuses a value with a line break", () => {
  expect(() => writeEnvVar(file(), "K", "a\nb")).toThrow();
});
