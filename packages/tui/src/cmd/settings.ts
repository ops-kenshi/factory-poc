// `<alias> cmd settings …`: a setting is named by its path, e.g. `agent.testCommand` or `models.planning.model`.
import { type FactoryEvent, type SettingChange, type Settings } from "@factory/core";
import { type Ctx, done, Failed, type Result, table, type Thing, UsageError, when } from "./kit.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

function flat(o: Obj, prefix = ""): [string, unknown][] {
  return Object.entries(o).flatMap(([k, v]): [string, unknown][] => (isObj(v) ? flat(v, `${prefix}${k}.`) : [[prefix + k, v]]));
}

async function read(c: Ctx) {
  const path = `/projects/${(await c.project()).id}/settings`;
  return { path, all: await c.client.get<Settings>(path) };
}

// The API drops a key it doesn't know, so a name is checked against what's there (every setting always has a value).
function at(all: Settings, key: string): unknown {
  const hit = flat(all).find(([k]) => k.toLowerCase() === key.toLowerCase());
  if (!hit) throw new Failed(`No setting "${key}". See them all with \`settings get\``);
  return hit[1];
}

async function save(c: Ctx, path: string, all: Settings, key: string, value: unknown): Promise<Result> {
  const real = flat(all).find(([k]) => k.toLowerCase() === key.toLowerCase())![0];
  const before = at(all, key);
  if (JSON.stringify(before) === JSON.stringify(value)) return done(`${real} is that already`, { key: real, before, after: value });
  const [section, ...rest] = real.split(".") as [keyof Settings, ...string[]];
  const [k, inner] = rest as [string, string?];
  const patch = { [section]: { [k]: inner === undefined ? value : { ...((all[section] as Obj)[k] as Obj), [inner]: value } } };
  const why = c.value("why");
  const after = at(await c.client.patch<Settings>(`${path}${why ? `?why=${encodeURIComponent(why)}` : ""}`, patch), real);
  return done(`${real}: ${show(before)} → ${show(after)}`, { key: real, before, after });
}

function parse(key: string, v: string, now: unknown): unknown {
  if (typeof now === "boolean") {
    if (v !== "true" && v !== "false") throw new UsageError(`${key} is true or false`);
    return v === "true";
  }
  if (typeof now === "number") {
    if (!v.trim() || !Number.isFinite(Number(v))) throw new UsageError(`${key} is a number`);
    return Number(v);
  }
  if (Array.isArray(now)) {
    const list = (() => {
      try {
        return JSON.parse(v) as unknown;
      } catch {
        return null;
      }
    })();
    if (!Array.isArray(list)) throw new UsageError(`${key} is a list: give JSON, e.g. '["a","b"]', or use \`settings add\` and \`settings remove\``);
    return list;
  }
  return key.toLowerCase().startsWith("statuses.") && v === "null" ? null : v;
}

const list = (key: string, now: unknown): string[] => {
  if (!Array.isArray(now)) throw new UsageError(`${key} isn't a list: use \`settings set\``);
  return now as string[];
};

export const settings: Thing = {
  get: {
    args: "[key]",
    says: "every setting, or one (or a section, e.g. agent)",
    async run(c) {
      const { all } = await read(c);
      const key = c.at[0];
      if (!key) return { data: all, text: table(flat(all).map(([k, v]) => [k, show(v)])) };
      const under = flat(all).filter(([k]) => k.toLowerCase().startsWith(`${key.toLowerCase()}.`));
      if (under.length) return { data: Object.fromEntries(under), text: table(under.map(([k, v]) => [k, show(v)])) };
      const v = at(all, key);
      return { data: v, text: Array.isArray(v) ? v.join("\n") : show(v) };
    },
  },
  set: {
    args: "<key> <value>",
    says: "change one; \"\" empties it",
    options: ["why="],
    async run(c) {
      const [key, value] = c.at as [string, string];
      const { path, all } = await read(c);
      return save(c, path, all, key, parse(key, value, at(all, key)));
    },
  },
  add: {
    args: "<key> <item>",
    says: "add to a list, e.g. agent.allowBash \"Bash(just lint *)\"",
    options: ["why="],
    async run(c) {
      const [key, item] = c.at as [string, string];
      const { path, all } = await read(c);
      const now = list(key, at(all, key));
      return save(c, path, all, key, now.includes(item) ? now : [...now, item]);
    },
  },
  remove: {
    args: "<key> <item>",
    says: "take out of a list",
    options: ["why="],
    async run(c) {
      const [key, item] = c.at as [string, string];
      const { path, all } = await read(c);
      const now = list(key, at(all, key));
      if (!now.includes(item)) throw new Failed(`${key} doesn't have "${item}"`);
      return save(c, path, all, key, now.filter((x) => x !== item));
    },
  },
  history: {
    says: "what changed, newest first",
    options: ["limit="],
    async run(c) {
      const events = await c.client.get<FactoryEvent[]>(`${(await read(c)).path}/history?limit=${c.number("limit", 30)}`);
      const rows = events.flatMap((e) => {
        const p = e.payload as { changes?: SettingChange[]; sections?: string[]; why?: string };
        if (!p.changes) return [[when(e.at), (p.sections ?? []).join(", "), "(values weren't kept yet)"]];
        return p.changes.map((x) => [when(e.at), x.key, `${show(x.before)} → ${show(x.after)}${p.why ? `  (${p.why})` : ""}`]);
      });
      return { data: events, text: table(rows, "No changes yet") };
    },
  },
};
