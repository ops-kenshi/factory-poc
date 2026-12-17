// Footprints and snapshots over HTTP (see core/src/footprints.ts).
//
//   GET    /projects/:id/footprints?limit=n   newest first
//   GET    /projects/:id/snapshots            newest point first
//   POST   /projects/:id/snapshots {name, seq?}  a snapshot at seq (default: the newest footprint)
//   DELETE /snapshots/:id
//   POST   /snapshots/:id/restore/plan        what a restore would do, checked against ClickUp now (RestorePreview)
//   POST   /snapshots/:id/restore {overwrite}  restore: ok operations, plus the conflicts listed in overwrite
//
// A restore is refused while the project has a job that isn't finished (learn and prune don't touch ClickUp), so a running stage can't move cards in the
// middle of it. After a restore, the project syncs so its cards show their statuses.
import type { ClickUp } from "@factory/clickup";
import { KNOWLEDGE_JOB_TYPES, type RestorePreview } from "@factory/core";
import type { Db } from "@factory/db";
import type { EventLog } from "./event-log.ts";
import { checkRestore, restore } from "./footprints.ts";
import type { Projects } from "./projects.ts";
import { HttpError, json, type RouteFn } from "./server.ts";

export function snapshotRoutes(route: RouteFn, o: { db: Db; log: EventLog; clickup: () => Promise<ClickUp>; projects: Projects }): void {
  const { db, log } = o;
  const project = (id: string) => {
    const p = db.projects.get(id);
    if (!p) throw new HttpError(404, "No such project");
    return p;
  };
  const snapshot = (id: string) => {
    const s = db.footprints.snapshots.get(id);
    if (!s) throw new HttpError(404, "No such snapshot");
    return s;
  };
  const api = async () => {
    try {
      return (await o.clickup()).api;
    } catch (err) {
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
  };
  const upstream = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
  };

  // The footprints a restore to `s` undoes; `kinds` (in the body) keeps only those kinds, e.g. ["comment.create"].
  const toUndo = async (s: { projectId: string; seq: number }, req: Request) => {
    const b = (await req.json().catch(() => ({}))) as { kinds?: unknown; overwrite?: unknown };
    const kinds = Array.isArray(b.kinds) ? b.kinds.filter((k): k is string => typeof k === "string") : null;
    const all = db.footprints.after(s.projectId, s.seq);
    const overwrite = Array.isArray(b.overwrite) ? b.overwrite.filter((x): x is string => typeof x === "string") : [];
    return { footprints: kinds ? all.filter((f) => kinds.includes(f.kind)) : all, overwrite };
  };

  route("GET", "/projects/:id/footprints", ({ params, url }) => {
    const limit = Math.min(2000, Number(url.searchParams.get("limit") ?? 500) || 500);
    return json(db.footprints.list(project(params.id!).id, { limit }));
  });

  route("GET", "/projects/:id/snapshots", ({ params }) => json(db.footprints.snapshots.list(project(params.id!).id)));

  route("POST", "/projects/:id/snapshots", async ({ params, req }) => {
    const p = project(params.id!);
    const b = (await req.json().catch(() => ({}))) as { name?: unknown; seq?: unknown };
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (!name) throw new HttpError(400, "A snapshot needs a name");
    const head = db.footprints.head(p.id);
    const seq = typeof b.seq === "number" && Number.isInteger(b.seq) && b.seq >= 0 && b.seq <= head ? b.seq : head;
    const s = db.footprints.snapshots.create({ projectId: p.id, name, seq });
    log.append({ kind: "snapshot.created", source: "api", projectId: p.id, payload: { id: s.id, name, seq } });
    return json(s, 201);
  });

  route("DELETE", "/snapshots/:id", ({ params }) => {
    const s = snapshot(params.id!);
    db.footprints.snapshots.remove(s.id);
    log.append({ kind: "snapshot.removed", source: "api", projectId: s.projectId, payload: { id: s.id, name: s.name } });
    return json({ ok: true });
  });

  // POST /snapshots/:id/restore/plan {kinds?}  and  POST /snapshots/:id/restore {overwrite, kinds?}
  route("POST", "/snapshots/:id/restore/plan", async ({ params, req }) => {
    const s = snapshot(params.id!);
    const { footprints } = await toUndo(s, req);
    const a = await api();
    const plan = await upstream(() => checkRestore(a, footprints));
    return json({ snapshot: s, ...plan } satisfies RestorePreview);
  });

  route("POST", "/snapshots/:id/restore", async ({ params, req }) => {
    const s = snapshot(params.id!);
    const busy = db.jobs.open(s.projectId).filter((j) => !KNOWLEDGE_JOB_TYPES.includes(j.type));
    if (busy.length) throw new HttpError(409, `A ${busy[0]!.type} job is still running or waiting for a retry; cancel its work or let it finish first`);
    const { footprints, overwrite } = await toUndo(s, req);
    const a = await api();
    const result = await upstream(() => restore(a, db, footprints, overwrite));
    log.append({ kind: "snapshot.restored", source: "api", projectId: s.projectId, payload: { id: s.id, name: s.name, ...result } });
    // The cards' statuses as ClickUp has them now; a failed sync doesn't undo the restore.
    await o.projects.sync(s.projectId).catch(() => {});
    return json(result);
  });
}
