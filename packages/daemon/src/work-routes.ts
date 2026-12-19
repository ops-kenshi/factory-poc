// Works and jobs over HTTP. Every change is an event; the dispatcher does the rest.
//
//   GET   /projects/:id/works
//   POST  /projects/:id/regroup     work creation again, including cards already ignored or waiting on a human
//   GET   /projects/:id/jobs        recent jobs, each with its runs (and what each run's end reported, as `summary`)
//   POST  /jobs/:id/retry           a failed job, with a fresh budget
//   GET   /jobs/:id/refused         the commands its last run wasn't allowed to run, as rules you can add
//   GET   /needs-you                what waits for you, in every project: approvals, then stuck works
//   GET   /works/:id                the work, its jobs with their runs, and its artifacts (without content)
//   POST  /works/:id/go             start a pending work: cards to "ai working", worktree, Planning → Delivery
//   POST  /works/:id/cancel         stop its runs; the cards stay as they are
//   POST  /works/:id/delete         remove a work nothing runs for, with its jobs; its cards can be grouped again
//   POST  /works/:id/retry          retry its failed job
//   POST  /works/:id/replan {note?}   a waiting work from Planning on again, told why it got stuck and your note
//   GET   /works/:id/artifacts/:kind  the newest artifact of a kind, with its content
//   GET   /runs/:id/log?lines=n     a run's output as the pane shows it
import { formatLine } from "@factory/agent";
import { type ArtifactKind, KNOWLEDGE_JOB_TYPES, type NeedsYou, type Run, type RunPrompt } from "@factory/core";
import type { Db } from "@factory/db";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { allowChoices } from "./commands.ts";
import { undelivered } from "./deps.ts";
import { APPROVAL, BLOCKED } from "./dispatcher.ts";
import type { EventLog } from "./event-log.ts";
import { usageReader } from "./usage.ts";
import { body, HttpError, json, type RouteFn } from "./server.ts";

const NOTE_MAX = 8_000;
const PROMPT_MAX = 512 * 1024;

export function workRoutes(route: RouteFn, o: { db: Db; log: EventLog }): void {
  const { db, log } = o;
  const project = (id: string) => {
    const p = db.projects.get(id);
    if (!p) throw new HttpError(404, "No such project");
    return p;
  };

  const work = (id: string) => {
    const w = db.works.get(id);
    if (!w) throw new HttpError(404, "No such work");
    return w;
  };

  // Across every project: the changes waiting for approval (the ones holding a work first), then the stuck works.
  route("GET", "/needs-you", () => {
    const held: NeedsYou[] = [];
    const stuck: NeedsYou[] = [];
    const rest: NeedsYou[] = [];
    const seen = new Set<string>();
    for (const p of db.projects.list()) {
      const works = db.works.list(p.id);
      for (const c of db.knowledge.proposed(p.id)) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        const w = c.workId ? works.find((x) => x.id === c.workId && x.status === "waiting" && x.waitingReason?.startsWith(APPROVAL)) : undefined;
        (w ? held : rest).push({ kind: "approval", projectId: c.projectId, title: `Approve ${c.after.title}`, why: c.reason, holds: w?.number ?? null, target: { kind: "knowledge", id: c.id } });
      }
      for (const w of works) {
        if (w.status !== "waiting" || w.waitingReason?.startsWith(BLOCKED) || w.waitingReason?.startsWith(APPROVAL)) continue;
        stuck.push({ kind: "stuck", projectId: p.id, title: `WO-${w.number} ${w.title}`, why: w.waitingReason ?? "", holds: null, target: { kind: "work", id: w.id } });
      }
    }
    return json([...held, ...stuck, ...rest]);
  });

  route("GET", "/works/:id", ({ params }) => {
    const w = work(params.id!);
    return json({
      work: w,
      jobs: db.jobs.ofWork(w.id).map((j) => ({ ...j, runs: db.jobs.runs(j.id) })),
      artifacts: db.works.artifacts(w.id).map(({ content, ...a }) => ({ ...a, size: content?.length ?? 0 })),
    });
  });

  // An optional `note` for the work's next Claude run (`n` in the TUI).
  const noteOf = async (req: Request): Promise<string | null> => {
    const raw = (await req.text()).trim();
    if (!raw) return null;
    let note: unknown;
    try {
      note = (JSON.parse(raw) as { note?: unknown } | null)?.note;
    } catch {
      throw new HttpError(400, "The body must be a JSON object");
    }
    if (note === undefined || note === null) return null;
    if (typeof note !== "string" || note.length > NOTE_MAX) throw new HttpError(400, `note must be text of at most ${NOTE_MAX} characters`);
    return note.trim() || null;
  };

  route("POST", "/works/:id/go", async ({ req, params }) => {
    const w = work(params.id!);
    if (w.status !== "pending") throw new HttpError(409, `WO-${w.number} is ${w.status}, not pending`);
    const s = db.settings.get(w.projectId);
    if (!s.statuses["ai working"]) throw new HttpError(409, "Set the “ai working” status first (settings)");
    if (!s.statuses["ready for human"]) throw new HttpError(409, "Set the “ready for human” status first (settings)");
    const note = await noteOf(req);
    if (note) db.works.setNote(w.id, note);
    log.append({ kind: "work.go_requested", source: "api", projectId: w.projectId, workId: w.id });
    return json({ ok: true }, 202);
  });

  // Stops the work's running Claude stage; the work waits, and retrying it runs the stage again.
  route("POST", "/works/:id/stop", ({ params }) => {
    const w = work(params.id!);
    if (w.status !== "active") throw new HttpError(409, `WO-${w.number} is ${w.status}: nothing runs`);
    const running = db.jobs.ofWork(w.id).find((j) => j.state === "leased");
    if (!running) throw new HttpError(409, `WO-${w.number} has nothing running`);
    if (!["planning", "development", "testing"].includes(running.type)) throw new HttpError(409, `WO-${w.number} is at ${running.type}, a step that ends on its own in seconds: stop it after`);
    log.append({ kind: "work.stop_requested", source: "api", projectId: w.projectId, workId: w.id });
    return json({ ok: true }, 202);
  });

  route("POST", "/works/:id/cancel", ({ params }) => {
    const w = work(params.id!);
    if (w.status === "delivered" || w.status === "cancelled") throw new HttpError(409, `WO-${w.number} is ${w.status}`);
    log.append({ kind: "work.cancel_requested", source: "api", projectId: w.projectId, workId: w.id });
    return json({ ok: true }, 202);
  });

  // Only a work nothing runs for: a running job would come back to a work that's gone.
  route("POST", "/works/:id/delete", ({ params }) => {
    const w = work(params.id!);
    if (w.status === "active") throw new HttpError(409, `WO-${w.number} is active: cancel it first`);
    if (db.jobs.ofWork(w.id).some((j) => j.state === "leased")) throw new HttpError(409, `WO-${w.number} has a job running: wait for it to end`);
    log.append({ kind: "work.delete_requested", source: "api", projectId: w.projectId, workId: w.id });
    return json({ ok: true }, 202);
  });

  route("POST", "/works/:id/retry", async ({ req, params }) => {
    const w = work(params.id!);
    const note = await noteOf(req);
    // A failed job, or one held until you decide what learn proposed.
    const held = (j: { state: string }) => j.state === "waiting" && w.status === "waiting" && !!w.waitingReason?.startsWith(APPROVAL);
    const failed = db.jobs.ofWork(w.id).filter((j) => (j.state === "failed" || held(j)) && !KNOWLEDGE_JOB_TYPES.includes(j.type)).at(-1);
    // Blocked because the works it builds on are separate branches in review: with a note, it goes on and stacks them.
    const blocked = w.status === "waiting" && !!w.waitingReason?.startsWith(BLOCKED) && !undelivered(db, w).length;
    if (!failed && blocked) {
      if (!note) throw new HttpError(409, `WO-${w.number} is blocked: give a note to have it go on and stack the works it builds on`);
      db.tx(() => {
        db.works.setNote(w.id, note);
        db.works.setStacks(w.id, true);
      });
      log.append({ kind: "work.unblock_requested", source: "api", projectId: w.projectId, workId: w.id });
      return json({ ok: true, stacks: true }, 202);
    }
    if (!failed) throw new HttpError(409, `WO-${w.number} has no failed job`);
    if (note) db.works.setNote(w.id, note);
    log.append({ kind: "job.retry_requested", source: "api", projectId: w.projectId, workId: w.id, jobId: failed.id });
    return json({ ok: true }, 202);
  });

  route("POST", "/works/:id/replan", async ({ req, params }) => {
    const w = work(params.id!);
    const { note = "" } = await body(req);
    if (typeof note !== "string" || note.length > NOTE_MAX) throw new HttpError(400, `note must be text of at most ${NOTE_MAX} characters`);
    if (w.status !== "waiting") throw new HttpError(409, `WO-${w.number} is ${w.status}: only a waiting work can be planned again`);
    const failed = db.jobs.ofWork(w.id).find((j) => j.state === "failed" && (j.type === "worktree" || j.type === "tracker.move"));
    if (failed || !w.worktreePath) throw new HttpError(409, `WO-${w.number} stopped before Planning: retry it instead`);
    log.append({ kind: "work.replan_requested", source: "api", projectId: w.projectId, workId: w.id, payload: { note: note.trim() } });
    return json({ ok: true }, 202);
  });

  route("GET", "/works/:id/artifacts/:kind", ({ params }) => {
    const a = db.works.artifacts(work(params.id!).id, params.kind as ArtifactKind)[0];
    if (!a) throw new HttpError(404, `No ${params.kind} yet`);
    return json(a);
  });

  route("GET", "/runs/:id/log", ({ params, url }) => {
    const run = db.jobs.getRun(params.id!);
    if (!run) throw new HttpError(404, "No such run");
    const lines = Math.min(2000, Number(url.searchParams.get("lines") ?? 300) || 300);
    const file = join(run.dir, "events.jsonl");
    // Cards by name, not id (grouping's answer names them).
    const projectId = db.jobs.get(run.jobId)?.projectId;
    const cardName = (id: string) => {
      const c = projectId ? db.cards.get(projectId, id) : null;
      return c ? (c.customId ? `${c.customId} ${c.name}` : c.name) : null;
    };
    // The pane formatter's colours, for a reader that draws them (?ansi=1, the TUI); else dropped. With them, Claude's
    // own text is marked (TEXT_MARK) for the reader to draw as Markdown.
    const ansi = url.searchParams.get("ansi") === "1";
    const out = existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .flatMap((l) => (formatLine(l, { cardName, markText: ansi }) ?? "\u0000").split("\n"))
          .map((l) => (l === "\u0000" ? null : l))
          .filter((l): l is string => l !== null)
      : [];
    return json({ run, lines: out.slice(-lines).map((l) => (ansi ? l : l.replace(/\x1b\[[0-9;]*m/g, ""))) });
  });

  // Claude's usage limits as the newest runs saw them (usage.ts).
  const usage = usageReader();
  route("GET", "/usage", () => json(usage(db.jobs.recentRuns(10))));

  // What Claude was given for a run: its prompt (prompt.md) and system prompt (system.md); null where the run has none
  // (a job run in the daemon, or files gone). Each cut at 512 KB.
  route("GET", "/runs/:id/prompt", ({ params }) => {
    const run = db.jobs.getRun(params.id!);
    if (!run) throw new HttpError(404, "No such run");
    const read = (name: string) => {
      const file = join(run.dir, name);
      if (!existsSync(file)) return null;
      const text = readFileSync(file, "utf8");
      return text.length > PROMPT_MAX ? `${text.slice(0, PROMPT_MAX)}\n… (cut at 512 KB)` : text;
    };
    return json({ prompt: read("prompt.md"), system: read("system.md") } satisfies RunPrompt);
  });

  route("GET", "/projects/:id/works", ({ params }) => json(db.works.list(project(params.id!).id)));

  route("POST", "/projects/:id/regroup", ({ params }) => {
    const p = project(params.id!);
    if (!db.settings.get(p.id).statuses["ready for ai"]) throw new HttpError(409, "Set the “ready for ai” status first (settings)");
    if (db.jobs.open(p.id, "work-creation").length) throw new HttpError(409, "Work creation is already running for this project");
    const e = log.append({ kind: "work_creation.requested", source: "api", projectId: p.id });
    return json({ seq: e?.seq ?? null }, 202);
  });

  route("GET", "/projects/:id/jobs", ({ params, url }) => {
    const limit = Math.min(100, Number(url.searchParams.get("limit") ?? 20) || 20);
    const withEnd = (r: Run) => {
      const { costUsd: _c, attempt: _a, type: _t, ...summary } = (db.events.runEnd(r.id)?.payload ?? {}) as Record<string, unknown>;
      return { ...r, summary };
    };
    return json(db.jobs.recent(project(params.id!).id, limit).map((j) => ({ ...j, runs: db.jobs.runs(j.id).map(withEnd) })));
  });

  route("GET", "/jobs/:id/refused", ({ params }) => {
    const job = db.jobs.get(params.id!);
    if (!job) throw new HttpError(404, "No such job");
    const last = db.jobs.runs(job.id).sort((a, b) => b.startedAt - a.startedAt)[0];
    const refused = last ? db.events.runEnd(last.id)?.payload.refused : null;
    return json(allowChoices(Array.isArray(refused) ? refused.map(String) : [], db.settings.get(job.projectId).agent.allowBash));
  });

  route("POST", "/jobs/:id/retry", ({ params }) => {
    const job = db.jobs.get(params.id!);
    if (!job) throw new HttpError(404, "No such job");
    if (job.state !== "failed") throw new HttpError(409, `The job is ${job.state}, not failed`);
    log.append({ kind: "job.retry_requested", source: "api", projectId: job.projectId, jobId: job.id });
    return json({ ok: true }, 202);
  });
}
