// Read-only ClickUp checks for M1. Nothing here changes ClickUp.
//
//   bun packages/clickup/src/cli.ts browse                      workspaces
//   bun packages/clickup/src/cli.ts browse <team>               spaces
//   bun packages/clickup/src/cli.ts browse <team> <space>       folders and their lists
//   bun packages/clickup/src/cli.ts statuses <folder> [--lists a,b]   (plus a first guess per step)
//   bun packages/clickup/src/cli.ts sync <folder> [--lists a,b] [--statuses "a,b"] [--since <ms>] [--markdown]
//   bun packages/clickup/src/cli.ts comments <task>             each comment's rich text as ClickUp keeps it (JSON)
//
// --token-source cards-keychain (default) | factory-keychain
import { guessStatuses, STEPS } from "@factory/core";
import { connect, readToken, TOKEN_SOURCES, type TokenSource, taskMarkdown } from "./index.ts";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const value = args[i + 1];
  args.splice(i, value === undefined || value.startsWith("--") ? 1 : 2);
  return value === undefined || value.startsWith("--") ? "" : value;
};
const csv = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

const source = (flag("token-source") ?? "cards-keychain") as TokenSource;
if (!TOKEN_SOURCES.includes(source)) throw new Error(`--token-source must be one of ${TOKEN_SOURCES.join(", ")}`);
const lists = csv(flag("lists"));
const statuses = csv(flag("statuses"));
const since = flag("since");
const withMarkdown = flag("markdown") !== undefined;
const [command, a, b] = args;

const cu = connect(await readToken(source));
const iso = (ms?: string | number) => (ms ? new Date(Number(ms)).toISOString() : "-");

switch (command) {
  case "browse": {
    if (!a) for (const t of await cu.hierarchy.teams()) console.log(`${t.id}  ${t.name}`);
    else if (!b) for (const s of await cu.hierarchy.spaces(a)) console.log(`${s.id}  ${s.name}`);
    else
      for (const f of await cu.hierarchy.folders(b)) {
        console.log(`${f.id}  ${f.name}`);
        for (const l of f.lists) console.log(`    list ${l.id}  ${l.name}`);
      }
    break;
  }
  case "statuses": {
    if (!a) throw new Error("usage: statuses <folder> [--lists a,b]");
    const r = await cu.hierarchy.folderStatuses(a, lists);
    console.log(`${r.lists.length} lists: ${r.lists.map((l) => l.name).join(", ")}`);
    for (const s of r.statuses) {
      const missing = r.lists.length - s.lists.length;
      console.log(`  ${s.status.padEnd(24)} ${(s.type ?? "").padEnd(7)} ${missing ? `missing in ${missing} list(s)` : ""}`);
    }
    if (r.mismatched) console.log("Warning: the lists don't all have the same statuses.");
    const guess = guessStatuses(r.statuses.map((s) => s.status));
    console.log("\nFirst guess per step (onboarding lets you change it):");
    for (const step of STEPS) console.log(`  ${step.padEnd(16)} ${guess[step] ?? "-- pick by hand"}`);
    break;
  }
  case "sync": {
    if (!a) throw new Error("usage: sync <folder> [--lists a,b] [--statuses a,b] [--since <ms>] [--markdown]");
    const listIds = lists ?? (await cu.api.getListIds(a));
    const started = Date.now();
    const tasks = await cu.api.getTasks(listIds, {
      statuses,
      updatedSince: since ? Number(since) : undefined,
      includeClosed: true,
    });
    console.log(`${tasks.length} task(s) from ${listIds.length} list(s) in ${Date.now() - started} ms`);
    for (const t of tasks) {
      console.log(`  ${(t.custom_id ?? t.id).padEnd(12)} ${(t.status?.status ?? "-").padEnd(18)} ${iso(t.date_updated)}  ${t.name}`);
    }
    const first = tasks[0];
    if (withMarkdown && first) {
      console.log(`\n--- task.md of ${first.id} (rendered, nothing downloaded or written) ---\n`);
      console.log((await taskMarkdown(cu.api, first.id)).markdown);
    }
    break;
  }
  case "comments": {
    if (!a) throw new Error("usage: comments <task>");
    // The blocks only (formatting, colours, lists), not who wrote them.
    for (const c of await cu.api.getComments(a)) console.log(JSON.stringify({ id: c.id, date: iso(c.date), text: c.comment_text, comment: c.comment ?? [] }, null, 1));
    break;
  }
  default:
    console.log("usage: browse [team [space]] | statuses <folder> | sync <folder> | comments <task>   (see the top of this file)");
}
