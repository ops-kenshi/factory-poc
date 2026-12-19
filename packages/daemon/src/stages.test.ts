import { expect, test } from "bun:test";
import { plannedDeps, plannedGenerate, plannedTestCommand, slug } from "./stages.ts";

test("the plan's last Test command line says whether the gate runs, and a plan that doesn't say keeps it", () => {
  expect(plannedTestCommand("## Test plan\n\n- `test -f a`\n\nTest command: skip")).toBe(false);
  expect(plannedTestCommand("Test command: `skip` (config only)")).toBe(false);
  expect(plannedTestCommand("**Test command:** skip")).toBe(false);
  expect(plannedTestCommand("- test command: SKIP")).toBe(false);
  expect(plannedTestCommand("Test command: run")).toBe(true);
  expect(plannedTestCommand("Test command: skip\n\n## Test plan\n\nTest command: run")).toBe(true);
  expect(plannedTestCommand("Test command: pytest")).toBe(true);
  expect(plannedTestCommand("plan")).toBe(true);
  expect(plannedTestCommand("We skip nothing. The test command: we run it.")).toBe(true);
});

test("the plan's Generate section is its first sh block, and nothing when there's none", () => {
  const plan = "## Steps\n\n```sh\nnot this\n```\n\n## Generate\n\nMakes the lockfile.\n\n```sh\ndocker run --rm node:22-alpine npm i\necho done\n```\n\n## Open questions\n\nNone.";
  expect(plannedGenerate(plan)).toBe("docker run --rm node:22-alpine npm i\necho done");
  expect(plannedGenerate("## Generate\n\n```\nmake lock\n```")).toBe("make lock");
  expect(plannedGenerate("## Generate\n\nNothing to generate.\n\n## Open questions\n\n```sh\nnope\n```")).toBeNull();
  expect(plannedGenerate("## Steps\n\n```sh\nnot this\n```")).toBeNull();
});

test("a branch name is a few whole words of the title, without filler", () => {
  expect(slug("Pin frontend and backend dependencies and add Dependabot")).toBe("pin-frontend-backend");
  expect(slug("Add the feature")).toBe("add-feature");
  expect(slug("Make the backend database URL configurable and add a pytest suite")).toBe("make-backend-database");
  expect(slug("Fix the root cause of the suppressed 'readonly property' error")).toBe("fix-root-cause");
  expect(slug("Supercalifragilisticexpialidocious-and-more")).toBe("supercalifragilisticexpi");
  expect(slug("!!!")).toBe("work");
  for (const t of ["Add Makefile check targets and a pull-request CI workflow", "Remove stale repo files: committed DB, root Python stub, version-bump hook"])
    expect(slug(t).length).toBeLessThanOrEqual(24);
});

test("the plan's Depends on section: a WO number and why per line; None or no section is none", () => {
  const plan = "## Steps\n\n- WO-9: not here\n\n## Depends on\n\n- WO-3: adds the endpoint this calls\n* **WO-12** — the shared config\n- WO-3: twice\n\n## Test plan\n\n- WO-7: not this";
  expect(plannedDeps(plan)).toEqual([
    { number: 3, reason: "twice" },
    { number: 12, reason: "the shared config" },
  ]);
  expect(plannedDeps("## Depends on\n\nNone")).toEqual([]);
  expect(plannedDeps("## Steps\n\n1. Go")).toEqual([]);
  expect(plannedDeps("## Depends on\n- WO-5: last section")).toEqual([{ number: 5, reason: "last section" }]);
});
