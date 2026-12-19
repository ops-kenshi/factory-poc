// Takes everyone but you off the watchers ("followers" in ClickUp) of every card in one list. You are whoever owns the
// ClickUp token; --keep keeps others too. A dry run unless --yes.
//
//   bun packages/clickup/src/watchers.ts <list-id> [--keep <user-id>,…] [--yes] [--token-source cards-keychain|factory-keychain]
//
// The list id is the number after /li/ in the list's link. Removing goes through PUT /task/{id} with
// {"watchers": {"add": [], "rem": [ids]}} (ClickUp's Update Task); the first card is read back after it, and the script
// stops there if the watchers didn't change, so nothing else is tried with a call that doesn't work.
import { connect, readToken, TOKEN_SOURCES, type TokenSource } from "./index.ts";

type Watcher = { id: number; username?: string; email?: string };

const args = process.argv.slice(2);
const take = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, v === undefined || v.startsWith("--") ? 1 : 2);
  return v === undefined || v.startsWith("--") ? "" : v;
};
const apply = take("yes") !== undefined;
const keepMore = (take("keep") ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
const source = (take("token-source") ?? "cards-keychain") as TokenSource;
const [listId] = args;
if (!listId || !/^\d+$/.test(listId) || !TOKEN_SOURCES.includes(source)) {
  console.error("usage: watchers.ts <list-id> [--keep <user-id>,…] [--yes] [--token-source cards-keychain|factory-keychain]");
  process.exit(2);
}

const cu = connect(await readToken(source));
const who = (w: Watcher) => `${w.username ?? "?"} (${w.id})`;
const { user: me } = await cu.request<{ user: Watcher }>("/user");
const keep = new Set([me.id, ...keepMore]);
const list = await cu.api.getList(listId);
// Every card of the list, closed ones too, each checked to be in it.
const tasks = (await cu.api.getTasks([listId], { includeClosed: true })).filter((t) => String(t.list?.id) === listId);
console.log(`${list.name} (${listId}): ${tasks.length} cards. Kept: ${who(me)}${keepMore.length ? `, ${keepMore.join(", ")}` : ""}`);

const watchersOf = async (id: string) => ((await cu.request<{ watchers?: Watcher[] }>(`/task/${id}`)).watchers ?? []).filter((w) => typeof w.id === "number");
let removed = 0;
let checked = false;
for (const t of tasks) {
  const off = (await watchersOf(t.id)).filter((w) => !keep.has(w.id));
  if (!off.length) continue;
  console.log(`${t.id}  ${t.name}\n    ${apply ? "removing" : "would remove"}: ${off.map(who).join(", ")}`);
  if (!apply) continue;
  await cu.request(`/task/${t.id}`, { method: "PUT", body: JSON.stringify({ watchers: { add: [], rem: off.map((w) => w.id) } }) });
  if (!checked) {
    const still = (await watchersOf(t.id)).filter((w) => off.some((o) => o.id === w.id));
    if (still.length) {
      console.error(`ClickUp accepted the change but ${still.map(who).join(", ")} still watch ${t.id}: stopping, nothing else was changed.`);
      process.exit(1);
    }
    checked = true;
  }
  removed += off.length;
}
console.log(apply ? `Removed ${removed} watcher${removed === 1 ? "" : "s"}.` : "Nothing was changed. Add --yes to do it.");
