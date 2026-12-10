import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeVersion } from "./code-version.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

test("the code version changes with the code, but not with tests or other files", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-code-"));
  dirs.push(root);
  mkdirSync(join(root, "packages/daemon/src"), { recursive: true });
  mkdirSync(join(root, "packages/daemon/prompts"), { recursive: true });
  writeFileSync(join(root, "packages/daemon/src/a.ts"), "export const a = 1;\n");
  const v1 = codeVersion(root);
  expect(codeVersion(root)).toBe(v1);

  writeFileSync(join(root, "packages/daemon/src/a.test.ts"), "test\n");
  writeFileSync(join(root, "README.md"), "docs\n");
  expect(codeVersion(root)).toBe(v1);

  writeFileSync(join(root, "packages/daemon/prompts/planning.md"), "plan\n");
  const v2 = codeVersion(root);
  expect(v2).not.toBe(v1);
  writeFileSync(join(root, "packages/daemon/src/a.ts"), "export const a = 2;\n");
  expect(codeVersion(root)).not.toBe(v2);
});
