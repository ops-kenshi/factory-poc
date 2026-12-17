import { expect, test } from "bun:test";
import { allowChoices, toolDirs, toolEnv } from "./commands.ts";

const labels = (refused: string[], have: string[] = []) => allowChoices(refused, have).map((c) => c.label);

test("a tool's command is allowed with its arguments, any other as it is", () => {
  expect(allowChoices(["npm install --prefix frontend", "npm install", "npm --version"], [])).toEqual([
    { label: "npm install …", rules: ["Bash(npm install)", "Bash(npm install *)"] },
    { label: "npm --version", rules: ["Bash(npm --version)"] },
  ]);
  expect(labels(["npm install"], ["Bash(npm install)", "Bash(npm install *)"])).toEqual([]);
});

test("a joined command gives only its tool parts", () => {
  expect(labels(["cat -n a | head -20; ls -a frontend; npm ci && echo done"])).toEqual(["npm ci …"]);
});

test("what can't help, isn't factory's to allow, or would read as a wildcard is never offered", () => {
  expect(labels(["nvm use 22", "git push origin x", "gh pr create", "sudo npm install", "rm -r x", "curl https://x", "ls *", "npm install $(cat x)", "echo 'a'", "node -e \"x\""])).toEqual([]);
});

test("a PATH folder that isn't there is an error, not another version used silently", () => {
  expect(toolEnv(toolDirs(["/usr/bin"])).PATH).toStartWith("/usr/bin:");
  expect(toolEnv([])).toEqual({});
  expect(() => toolDirs(["/nope/node@22/bin"])).toThrow("isn't there");
});
