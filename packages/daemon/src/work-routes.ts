// Works and jobs over HTTP. Every change is an event; the dispatcher does the rest.
//
//   GET   /projects/:id/works
//   POST  /projects/:id/regroup     work creation again, including cards already ignored or waiting on a human
//   GET   /projects/:id/jobs        recent jobs, each with its runs
//   POST  /jobs/:id/retry           a failed job, with a fresh budget
import type { Db } from "@factory/db";
import type { EventLog } from "./event-log.ts";
import { HttpError, json, type RouteFn } from "./server.ts";

export function workRoutes(route: RouteFn, o: { db: Db; log: EventLog }): void {
  const { db, log } = o;
  const project = (id: string) => {
    const p = db.projects.get(id);
    if (!p) throw new HttpError(404, "No such project");
    return p;
  };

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
    return json(db.jobs.recent(project(params.id!).id, limit).map((j) => ({ ...j, runs: db.jobs.runs(j.id) })));
  });

  route("POST", "/jobs/:id/retry", ({ params }) => {
    const job = db.jobs.get(params.id!);
    if (!job) throw new HttpError(404, "No such job");
    if (job.state !== "failed") throw new HttpError(409, `The job is ${job.state}, not failed`);
    log.append({ kind: "job.retry_requested", source: "api", projectId: job.projectId, jobId: job.id });
    return json({ ok: true }, 202);
  });
}
