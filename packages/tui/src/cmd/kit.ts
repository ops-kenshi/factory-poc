// What every command of `<alias> cmd` is made of: its shape, its arguments, and how it finds a project, a work, a job.
import type { DaemonClient, Job, MachineConfig, Project, Run, Work } from "@factory/core";
import { isAbsolute, relative } from "node:path";

/** Wrong arguments: exit 2. */
export class UsageError extends Error {}
/** It couldn't be done: exit 1. */
export class Failed extends Error {}

export interface Result {
  // What --json prints.
  data: unknown;
  // What's printed otherwise.
  text: string;
  // 1 when some of it failed.
  code?: number;
}

export interface Command {
  // Its arguments as the help shows them. `<x>` must be given, `[x]` may be, and `…` takes any number.
  args?: string;
  says: string;
  // `=` at the end: the option takes a value.
  options?: string[];
  run(c: Ctx): Promise<Result>;
}
export type Thing = Record<string, Command>;

export interface Env {
  config: MachineConfig;
  client: DaemonClient;
  cwd: string;
  stdin: () => Promise<string>;
  // Progress, apart from the result.
  progress: (line: string) => void;
}

export type JobRow = Job & { runs: (Run & { summary?: Record<string, unknown> })[] };

const COMMON = ["json", "project=", "help"];
const SHORT: Record<string, string> = { "-p": "--project", "-h": "--help" };

export interface Args {
  at: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

/** Options may stand anywhere; everything after `--` is an argument. */
export function parseArgs(argv: string[], options: string[] = []): Args {
  const known = [...COMMON, ...options];
  const out: Args = { at: [], flags: new Set(), values: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === "--") {
      out.at.push(...argv.slice(i + 1));
      break;
    }
    const a = SHORT[raw] ?? raw;
    if (!a.startsWith("--")) {
      if (/^-[a-z]$/i.test(a)) throw new UsageError(`There's no option ${a}`);
      out.at.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq < 0 ? undefined : eq);
    if (known.includes(name)) {
      if (eq >= 0) throw new UsageError(`--${name} takes no value`);
      out.flags.add(name);
    } else if (known.includes(`${name}=`)) {
      const v = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      out.values.set(name, v);
    } else throw new UsageError(`There's no option --${name}`);
  }
  return out;
}

/** Checks how many arguments were given against a command's `args`. */
export function checkArgs(at: string[], args = ""): void {
  const must = args.match(/<[^>]+>/g)?.length ?? 0;
  const may = args.match(/\[[^\]]+\]/g)?.length ?? 0;
  if (at.length < must) throw new UsageError(`It needs ${args}`);
  if (!args.includes("…") && at.length > must + may) throw new UsageError(`Too many arguments: "${at[must + may]}"`);
}

export class Ctx {
  constructor(
    readonly env: Env,
    readonly args: Args,
  ) {}
  get client() {
    return this.env.client;
  }
  get at() {
    return this.args.at;
  }
  flag = (name: string) => this.args.flags.has(name);
  value = (name: string) => this.args.values.get(name);

  number(name: string, or: number): number {
    const v = this.value(name);
    if (v === undefined) return or;
    const n = Number(v);
    if (!v.trim() || !Number.isInteger(n) || n < 1) throw new UsageError(`--${name} needs a whole number over 0`);
    return n;
  }

  /** A long text: `--<name> "…"`, `--<name> -` (stdin), or `--<name>-file <path>`. */
  async text(name: string): Promise<string | undefined> {
    const v = this.value(name);
    const file = this.value(`${name}-file`);
    if (v !== undefined && file !== undefined) throw new UsageError(`Give --${name} or --${name}-file, not both`);
    if (file !== undefined) {
      const f = Bun.file(file);
      if (!(await f.exists())) throw new UsageError(`No file ${file}`);
      return f.text();
    }
    return v === "-" ? this.env.stdin() : v;
  }

  private found: Promise<Project> | null = null;
  /** The project given with -p, the only one, or the one whose repo this is. */
  project(): Promise<Project> {
    return (this.found ??= (async () => {
      const all = await this.client.get<Project[]>("/projects");
      const names = all.map((p) => p.name).join(", ");
      const want = this.value("project");
      if (want !== undefined) {
        const p = all.find((x) => x.id === want || x.name.toLowerCase() === want.toLowerCase());
        if (!p) throw new Failed(`No project "${want}". There's: ${names || "none yet"}`);
        return p;
      }
      if (all.length === 1) return all[0]!;
      if (!all.length) throw new Failed("There's no project yet");
      const inside = (p: Project) => {
        const r = relative(p.repoPath, this.env.cwd);
        return !r.startsWith("..") && !isAbsolute(r);
      };
      const here = all.filter(inside).sort((a, b) => b.repoPath.length - a.repoPath.length)[0];
      if (!here) throw new UsageError(`Which project? Add -p <name>: ${names}`);
      return here;
    })());
  }

  async works(): Promise<Work[]> {
    return this.client.get<Work[]>(`/projects/${(await this.project()).id}/works`);
  }

  /** The works named (WO-3, 3), or all of them for `all`. */
  async pickWorks(names: string[]): Promise<Work[]> {
    const all = await this.works();
    if (names.length === 1 && names[0]!.toLowerCase() === "all") return all;
    const picked = names.map((name) => {
      const n = name.match(/^(?:wo-)?(\d+)$/i)?.[1];
      const w = all.find((x) => x.id === name || (n !== undefined && x.number === Number(n)));
      if (!w) throw new Failed(`No work "${name}"`);
      return w;
    });
    return [...new Set(picked)];
  }
  work = async (name: string): Promise<Work> => {
    if (name.toLowerCase() === "all") throw new UsageError("This takes one work");
    return (await this.pickWorks([name]))[0]!;
  };

  async jobs(limit = 100): Promise<JobRow[]> {
    return this.client.get<JobRow[]>(`/projects/${(await this.project()).id}/jobs?limit=${limit}`);
  }
  async job(id: string): Promise<JobRow> {
    return byId(await this.jobs(), id, "job");
  }
}

// Generated ids are long and start alike: lists show their end, which is enough to name one.
export const short = (id: string) => (/^[\da-f]{8}-[\da-f-]{27}$/.test(id) ? id.slice(-8) : id);

/** The one whose id is `id`, or ends with it. */
export function byId<T extends { id: string }>(all: T[], id: string, what: string): T {
  const hits = id.length >= 4 ? all.filter((x) => x.id === id || x.id.endsWith(id)) : [];
  if (hits.length > 1) throw new Failed(`"${id}" fits ${hits.length} ${what}s: give more of it`);
  if (!hits[0]) throw new Failed(`No ${what} "${id}"`);
  return hits[0];
}

export const firstLine = (s: string | null | undefined) => (s ?? "").split("\n").find((l) => l.trim())?.trim() ?? "";
export const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString("sv-SE") : "-");

/** Rows in columns, two spaces apart; the last one isn't padded. */
export function table(rows: string[][], none = "none"): string {
  if (!rows.length) return none;
  const width = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(width[i]!))).join("  ").trimEnd()).join("\n");
}

export const done = (text: string, data: unknown = { ok: true }): Result => ({ data, text });
