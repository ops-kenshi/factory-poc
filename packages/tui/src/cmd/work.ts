// `<alias> cmd work …`, `job …` and `card …`.
import { type AllowChoice, type Artifact, blockersOf, type Card, KNOWLEDGE_JOB_TYPES, type ListStatusResult, type NeedsYou, type SyncResult, type Work } from "@factory/core";
import { type Command, type Ctx, done, Failed, firstLine, type JobRow, type Result, short, table, type Thing, UsageError, when } from "./kit.ts";

const name = (w: Pick<Work, "number">) => `WO-${w.number}`;
const stageOf = (w: Work) => w.stages.find((s) => s.state === "failed" || s.state === "running")?.name ?? w.stages.find((s) => s.state === "pending")?.name ?? "-";
const failedJob = (jobs: JobRow[]) => jobs.filter((j) => j.state === "failed" && !KNOWLEDGE_JOB_TYPES.includes(j.type)).at(-1);
const POLL_MS = 2000;

const steps: Record<"go" | "retry" | "stop" | "cancel" | "delete", string> = { go: "started", retry: "retrying", stop: "stopped", cancel: "cancelled", delete: "deleted" };

// The same step on several works; one that's refused doesn't stop the rest.
async function each(c: Ctx, works: Work[], step: (w: Work) => keyof typeof steps | { skip: string }, dry = false, note: string | null = null): Promise<Result> {
  const rows: { work: string; did: string | null; note: string; failed?: true }[] = [];
  for (const w of works) {
    const s = step(w);
    if (typeof s === "object") {
      rows.push({ work: name(w), did: null, note: s.skip });
      continue;
    }
    try {
      if (!dry) await c.client.post(`/works/${w.id}/${s}`, ...(note ? [{ note }] : []));
      rows.push({ work: name(w), did: s, note: dry ? `would be ${steps[s]}` : steps[s] });
    } catch (err) {
      rows.push({ work: name(w), did: null, note: err instanceof Error ? err.message : String(err), failed: true });
    }
  }
  const title = new Map(works.map((w) => [name(w), w.title]));
  return { data: rows, text: table(rows.map((r) => [r.work, r.note, title.get(r.work)!]), "Nothing to do"), code: rows.some((r) => r.failed) ? 1 : 0 };
}

const one = (s: keyof typeof steps, says: string, withNote = false): Command => ({
  args: "<WO-n…>",
  says,
  ...(withNote ? { options: ["note=", "note-file="] } : {}),
  async run(c) {
    // `run all` and nothing else acts on every work.
    if (c.at.some((x) => x.toLowerCase() === "all")) throw new UsageError(`Name the works${s === "cancel" ? "" : ", or use `work run all`"}`);
    return each(c, await c.pickWorks(c.at), () => s, false, withNote ? ((await c.text("note")) ?? "").trim() || null : null);
  },
});

async function logOf(c: Ctx, jobs: JobRow[]): Promise<Result> {
  const run = jobs.flatMap((j) => j.runs).sort((a, b) => b.startedAt - a.startedAt)[0];
  if (!run) throw new Failed("Nothing has run yet");
  const log = await c.client.get<{ lines: string[] }>(`/runs/${run.id}/log?lines=${c.number("lines", 100)}`);
  return { data: log, text: log.lines.join("\n") || `No output. Its files: ${run.dir}` };
}

const refusedText = (choices: AllowChoice[]) => choices.flatMap((r) => r.rules.map((x) => `  ${x}`)).join("\n");

export const work: Thing = {
  needs: {
    says: "what waits for you, in every project: approvals first (knowledge approve), then stuck works",
    async run(c) {
      const needs = await c.client.get<NeedsYou[]>("/needs-you");
      const what = (n: NeedsYou) => (n.kind === "stuck" ? firstLine(n.why) : `${n.holds ? `holds WO-${n.holds} · ` : ""}${firstLine(n.why)}`);
      return { data: needs, text: table(needs.map((n) => [n.kind, n.kind === "approval" ? short(n.target.id) : n.title.split(" ")[0]!, n.title, what(n)]), "Nothing waits for you") };
    },
  },
  list: {
    says: "the works, with their stage and what they wait for",
    options: ["status="],
    async run(c) {
      const status = c.value("status");
      const works = (await c.works()).filter((w) => !status || w.status === status);
      return { data: works, text: table(works.map((w) => [name(w), w.status, stageOf(w), w.title, firstLine(w.waitingReason)]), "No works") };
    },
  },
  show: {
    args: "<WO-n>",
    says: "all about one: stages, why it's stuck, refused commands, cards, runs",
    async run(c) {
      const w = await c.work(c.at[0]!);
      const d = await c.client.get<{ work: Work; jobs: JobRow[]; artifacts: Omit<Artifact, "content">[] }>(`/works/${w.id}`);
      const failed = failedJob(d.jobs);
      const refused = failed ? await c.client.get<AllowChoice[]>(`/jobs/${failed.id}/refused`) : [];
      const cards = new Map((await c.client.get<Card[]>(`/projects/${w.projectId}/cards`)).map((x) => [x.id, x]));
      const runs = d.jobs.flatMap((j) => j.runs.map((r) => ({ j, r }))).sort((a, b) => b.r.startedAt - a.r.startedAt);
      const part = (title: string, body: string) => (body ? [`\n${title}`, body] : []);
      // The works it builds on, and how each stands.
      const blockers = w.deps?.length ? blockersOf(w, await c.client.get<Work[]>(`/projects/${w.projectId}/works`)) : [];
      // Its cards' budget, and what its runs have cost.
      const spent = runs.reduce((a, { r }) => a + (r.costUsd ?? 0), 0);
      const budget = `Budget: ${!w.budget ? "unknown (the daemon is older than budgets: daemon reload)" : w.budget.usd === null ? "none (no card names one)" : `$${w.budget.usd} from ${w.budget.cards} of ${w.cards.length} card${w.cards.length === 1 ? "" : "s"}`} · spent $${spent.toFixed(3)}`;
      const text = [
        `${name(w)} · ${w.title}`,
        `${w.status}${w.waitingReason ? `: ${w.waitingReason}` : ""}`,
        w.summary,
        budget,
        ...(w.prUrl ? [`PR: ${w.prUrl}`] : []),
        ...(w.branch ? [`Branch: ${w.branch}`] : []),
        ...(w.worktreePath ? [`Worktree: ${w.worktreePath}${w.cleanedAt ? " (removed)" : ""}`] : []),
        ...(w.prClosedAt ? [`PR ${w.prState === "MERGED" ? "merged" : "closed"}: ${new Date(w.prClosedAt).toLocaleString()}`] : []),
        ...(w.cleanedAt ? [`Cleaned up: ${new Date(w.cleanedAt).toLocaleString()}`] : []),
        ...part("Cards", w.cards.map((x) => `  ${cards.get(x.cardId)?.customId ?? x.cardId}  ${cards.get(x.cardId)?.name ?? ""}${x.part ? ` (${x.part})` : ""}`).join("\n")),
        ...part("Blockers", blockers.map((b) => `  ${name(b.work)}  ${b.work.title}  ${b.state}${b.work.prUrl ? `  ${b.work.prUrl}` : ""}${b.reason ? `  (${b.reason})` : ""}`).join("\n")),
        ...part("Stages", w.stages.map((s) => `  ${s.name.padEnd(12)}${s.state}`).join("\n")),
        ...part("Last error", failed?.lastError ?? ""),
        ...part("Commands it wasn't allowed to run (add one: settings add agent.allowBash \"<rule>\")", refusedText(refused)),
        ...part("Newest runs", table(runs.slice(0, 5).map(({ j, r }) => [`  ${j.type}`, r.outcome, when(r.startedAt), r.dir]), "")),
      ].join("\n");
      return { data: { ...d, refused, blockers }, text };
    },
  },
  plan: {
    args: "<WO-n>",
    says: "its newest plan",
    async run(c) {
      const a = await c.client.get<Artifact>(`/works/${(await c.work(c.at[0]!)).id}/artifacts/plan`);
      return { data: a, text: a.content ?? "" };
    },
  },
  log: {
    args: "<WO-n>",
    says: "the end of its newest run's output",
    options: ["lines="],
    run: async (c) => logOf(c, (await c.client.get<{ jobs: JobRow[] }>(`/works/${(await c.work(c.at[0]!)).id}`)).jobs),
  },
  run: {
    args: "<WO-n…|all>",
    says: "start what's pending and retry what's waiting (a finished work opens a PR)",
    options: ["dry-run"],
    async run(c) {
      const all = c.at.length === 1 && c.at[0]!.toLowerCase() === "all";
      const works = (await c.pickWorks(c.at)).filter((w) => !all || w.status === "pending" || w.status === "waiting").sort((a, b) => a.number - b.number);
      return each(c, works, (w) => (w.status === "pending" ? "go" : w.status === "waiting" ? "retry" : { skip: `is ${w.status} already` }), c.flag("dry-run"));
    },
  },
  go: one("go", "start pending works; --note is read by their first Claude run", true),
  retry: one("retry", "try a waiting work's failed stage again, with the same plan; --note is read by that run, and lets a blocked work stack the works it builds on", true),
  replan: {
    args: "<WO-n>",
    says: "plan a waiting work again, told why it got stuck and your note",
    options: ["note=", "note-file="],
    async run(c) {
      const w = await c.work(c.at[0]!);
      await c.client.post(`/works/${w.id}/replan`, { note: (await c.text("note")) ?? "" });
      return done(`${name(w)} is being planned again`);
    },
  },
  stop: one("stop", "halt a work's running Claude stage; it waits, and `work retry` runs the stage again"),
  cancel: one("cancel", "stop works; their cards, branch and worktree stay"),
  delete: {
    args: "<WO-n…|all>",
    says: "remove works that aren't running, with their jobs, so their cards can be grouped again; branches, worktrees and PRs stay",
    async run(c) {
      const works = c.at.some((x) => x.toLowerCase() === "all") ? await c.works() : await c.pickWorks(c.at);
      return each(c, works, () => "delete");
    },
  },
  wait: {
    args: "<WO-n…|all>",
    says: "until each is delivered, stuck or cancelled (exit 1 unless all are delivered)",
    options: ["timeout="],
    async run(c) {
      const until = Date.now() + c.number("timeout", 3600) * 1000;
      const all = c.at.length === 1 && c.at[0]!.toLowerCase() === "all";
      const ids = (await c.pickWorks(c.at)).filter((w) => !all || w.status === "active").map((w) => w.id);
      for (;;) {
        const works = (await c.works()).filter((w) => ids.includes(w.id));
        const open = works.filter((w) => w.status === "active");
        if (!open.length || Date.now() >= until) {
          const text = table(works.map((w) => [name(w), w.status === "active" ? `still running (${stageOf(w)})` : w.status, w.prUrl ?? firstLine(w.waitingReason)]), "Nothing is running");
          return { data: works, text, code: works.every((w) => w.status === "delivered") ? 0 : 1 };
        }
        await Bun.sleep(Math.min(POLL_MS, Math.max(0, until - Date.now())));
      }
    },
  },
};

export const job: Thing = {
  list: {
    says: "the newest jobs",
    options: ["limit="],
    async run(c) {
      const [jobs, works] = [await c.jobs(Math.min(100, c.number("limit", 20))), new Map((await c.works()).map((w) => [w.id, name(w)]))];
      return { data: jobs, text: table(jobs.map((j) => [short(j.id), j.type, (j.workId && works.get(j.workId)) || "-", j.state, when(j.updatedAt), firstLine(j.lastError)]), "No jobs") };
    },
  },
  show: {
    args: "<id>",
    says: "one job and its runs",
    async run(c) {
      const j = await c.job(c.at[0]!);
      const runs = table(j.runs.map((r) => [String(r.attempt), r.outcome, r.model ?? "-", when(r.startedAt), r.dir]), "not run yet");
      return { data: j, text: [`${j.type} · ${j.state} · ${j.id}`, ...(j.lastError ? [j.lastError] : []), runs].join("\n") };
    },
  },
  log: { args: "<id>", says: "the end of its newest run's output", options: ["lines="], run: async (c) => logOf(c, [await c.job(c.at[0]!)]) },
  refused: {
    args: "<id>",
    says: "the commands its last run wasn't allowed to run, as rules to allow",
    async run(c) {
      const r = await c.client.get<AllowChoice[]>(`/jobs/${(await c.job(c.at[0]!)).id}/refused`);
      return { data: r, text: refusedText(r) || "None" };
    },
  },
  retry: {
    args: "<id>",
    says: "try a failed job again",
    async run(c) {
      const j = await c.job(c.at[0]!);
      await c.client.post(`/jobs/${j.id}/retry`);
      return done(`${j.type} is retrying`);
    },
  },
};

const cards = async (c: Ctx) => c.client.get<Card[]>(`/projects/${(await c.project()).id}/cards`);

export const card: Thing = {
  list: {
    says: "the cards as last synced",
    options: ["status="],
    async run(c) {
      const status = c.value("status")?.toLowerCase();
      const list = (await cards(c)).filter((x) => !status || x.status.toLowerCase() === status);
      return { data: list, text: table(list.map((x) => [x.customId ?? x.id, x.status, x.workNumber === null ? "-" : `WO-${x.workNumber}`, x.name]), "No cards") };
    },
  },
  show: {
    args: "<id>",
    says: "one card with its description",
    async run(c) {
      const id = c.at[0]!.toLowerCase();
      const x = (await cards(c)).find((k) => k.id.toLowerCase() === id || k.customId?.toLowerCase() === id);
      if (!x) throw new Failed(`No card "${c.at[0]}"`);
      const description = (await c.client.get<Record<string, string>>(`/projects/${x.projectId}/cards/descriptions`))[x.id] ?? "";
      const triage = x.triage ? [`Grouping: ${x.triage === "ignored" ? "left out" : "needs more info"}${x.triageNote ? `: ${x.triageNote}` : ""}`] : [];
      return { data: { ...x, description }, text: [`${x.customId ?? x.id} · ${x.name}`, `${x.status}${x.workNumber === null ? "" : ` · in WO-${x.workNumber}`}`, x.url, ...triage, "", description].join("\n").trimEnd() };
    },
  },
  sync: {
    says: "read the cards from ClickUp now",
    async run(c) {
      const r = await c.client.post<SyncResult>(`/projects/${(await c.project()).id}/sync`, undefined, 120_000);
      return { data: r, text: `${r.changed} changed` };
    },
  },
  status: {
    args: "<list-id> <status>",
    says: "every card of one of the project's lists to a status; --yes does it, after a snapshot that undoes it",
    options: ["yes"],
    async run(c) {
      const [list, ...words] = c.at;
      const to = words.join(" ").trim();
      if (!list || !to) throw new UsageError("It needs the list's id (from its ClickUp link: …/li/<id>) and the status");
      const r = await c.client.post<ListStatusResult>(`/projects/${(await c.project()).id}/lists/${encodeURIComponent(list)}/status`, { to, apply: c.flag("yes") }, 300_000);
      const rows = table(r.moves.map((m) => [m.id, m.from, "→", r.to, m.name]), `All ${r.cards} cards are ${r.to} already`);
      const head = `${r.list.name} (${r.list.id}): ${r.moves.length} of ${r.cards} cards`;
      if (!r.applied) return { data: r, text: `${rows}\n\n${head} would move. Nothing was changed. Add --yes to do it.` };
      const failed = r.failed.length ? `\n${r.failed.length} failed:\n${r.failed.map((f) => `  ${f.id}  ${f.error}`).join("\n")}` : "";
      return { data: r, text: `${rows}\n\n${head} moved to ${r.to}. Undo: snapshot restore "${r.snapshot!.name}" --yes${failed}` };
    },
  },
  regroup: {
    says: "group the waiting cards into works again",
    async run(c) {
      await c.client.post(`/projects/${(await c.project()).id}/regroup`);
      return done("Grouping the cards");
    },
  },
};
