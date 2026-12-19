// The daemon's HTTP API on 127.0.0.1. Everything but /health needs the bearer secret.
//
//   GET   /health
//   GET   /projects                      POST /projects {name, repoPath, repoUrl?, settings?}
//   GET   /projects/:id
//   GET   /projects/:id/settings         PATCH /projects/:id/settings?why= {<section>: {...}}
//   GET   /projects/:id/settings/history?limit=   its settings.changed events, newest first
//   GET   /projects/:id/cards?status=
//   GET   /projects/:id/sync             POST /projects/:id/sync   (sync now; waits for it)
//   GET   /events?after=&project=&limit=   oldest first; with last=n instead of after, the newest n, newest first
//   GET   /events/stream?after=&project=   (SSE; Last-Event-ID resumes)
//   POST  /daemon/stop
//
// The API is a plain fetch handler, so tests call it without opening a port.
import { applySettingsPatch, defaultSettings, type FactoryEvent, type Health, settingChanges, SettingsError } from "@factory/core";
import type { Db } from "@factory/db";
import type { Server } from "bun";
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { authorized } from "./auth.ts";
import type { EventLog } from "./event-log.ts";
import { SOURCE } from "./intake.ts";
import type { Projects } from "./projects.ts";

export interface ApiOptions {
  secret: string;
  db: Db;
  log: EventLog;
  projects: Projects;
  startedAt: number;
  // codeVersion() at start.
  code: string;
  onStop: () => void;
  // Extra routes (the onboarding ones in setup.ts).
  extra?: (route: RouteFn) => void;
}

export type Handler = (req: Request, server?: Server<undefined>) => Promise<Response>;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Ctx = { req: Request; url: URL; params: Record<string, string>; server?: Server<undefined> };
type Route = { method: string; parts: string[]; open?: boolean; fn: (c: Ctx) => Response | Promise<Response> };
// `open`: no bearer secret asked; the route checks its caller itself.
export type RouteFn = (method: string, pattern: string, fn: Route["fn"], open?: boolean) => void;

export const json = (body: unknown, status = 200) => Response.json(body, { status });

export async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    if (typeof b === "object" && b !== null && !Array.isArray(b)) return b as Record<string, unknown>;
  } catch {}
  throw new HttpError(400, "The body must be a JSON object");
}

const num = (v: string | null, fallback: number) => (v !== null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : fallback);

// Matches "/projects/:id/sync"-style patterns; returns the params or null.
function match(parts: string[], path: string[]): Record<string, string> | null {
  if (parts.length !== path.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const want = parts[i]!;
    const got = path[i]!;
    if (want.startsWith(":")) params[want.slice(1)] = decodeURIComponent(got);
    else if (want !== got) return null;
  }
  return params;
}

export function createApi(o: ApiOptions): Handler {
  const { db, log, projects } = o;
  const routes: Route[] = [];
  const route = (method: string, pattern: string, fn: Route["fn"], open = false) =>
    routes.push({ method, parts: pattern.split("/").filter(Boolean), fn, open });

  const project = (id: string) => {
    const p = db.projects.get(id);
    if (!p) throw new HttpError(404, `No project ${id}`);
    return p;
  };

  route("GET", "/health", () => json({ ok: true, pid: process.pid, startedAt: o.startedAt, code: o.code } satisfies Health), true);

  route("GET", "/projects", () => json(db.projects.list()));

  route("POST", "/projects", async ({ req }) => {
    const b = await body(req);
    const name = typeof b.name === "string" ? b.name.trim() : "";
    const repoPath = typeof b.repoPath === "string" ? b.repoPath : "";
    if (!name) throw new HttpError(400, "name is required");
    if (!isAbsolute(repoPath) || !existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
      throw new HttpError(400, "repoPath must be an absolute path to a directory");
    }
    if (db.projects.list().some((p) => p.name === name)) throw new HttpError(409, `A project named "${name}" exists`);
    const settings = applySettingsPatch(defaultSettings(), b.settings ?? {});
    const repoUrl = typeof b.repoUrl === "string" && b.repoUrl ? b.repoUrl : null;
    const created = db.tx(() => {
      const p = db.projects.create({ name, repoPath, repoUrl });
      db.settings.put(p.id, settings);
      log.append({ kind: "project.created", source: "api", projectId: p.id, payload: { name } });
      return p;
    });
    projects.start(created.id);
    return json(created, 201);
  });

  route("GET", "/projects/:id", ({ params }) => json(project(params.id!)));

  route("GET", "/projects/:id/settings", ({ params }) => json(db.settings.get(project(params.id!).id)));

  route("PATCH", "/projects/:id/settings", async ({ req, url, params }) => {
    const id = project(params.id!).id;
    const patch = await body(req);
    const why = url.searchParams.get("why")?.slice(0, 400);
    const before = db.settings.get(id);
    const next = applySettingsPatch(before, patch);
    const changed = db.tx(() => {
      const sections = db.settings.put(id, next);
      if (db.knowledge.settingsSaved(id, before, next)) log.append({ kind: "knowledge.changed", source: "api", projectId: id });
      // A new folder: read it from the start.
      if (sections.includes("clickup")) db.sync.reset(id, SOURCE);
      if (sections.length) log.append({ kind: "settings.changed", source: "api", projectId: id, payload: { sections, changes: settingChanges(before, next), ...(why ? { why } : {}) } });
      return sections;
    });
    projects.settingsChanged(id, changed);
    return json(next);
  });

  route("GET", "/projects/:id/settings/history", ({ url, params }) =>
    json(db.events.latest({ projectId: project(params.id!).id, kind: "settings.changed", limit: Math.min(num(url.searchParams.get("limit"), 50), 1000) })),
  );

  route("GET", "/projects/:id/cards", ({ url, params }) =>
    json(db.cards.list(project(params.id!).id, { status: url.searchParams.get("status") ?? undefined })),
  );

  // For the TUI's search. Apart from /cards, which is read on every change.
  route("GET", "/projects/:id/cards/descriptions", ({ params }) => json(db.cards.descriptions(project(params.id!).id)));

  route("GET", "/projects/:id/sync", ({ params }) => json(db.sync.get(project(params.id!).id, SOURCE)));

  route("POST", "/projects/:id/sync", async ({ params }) => {
    const id = project(params.id!).id;
    try {
      return json(await projects.sync(id));
    } catch (err) {
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
  });

  route("GET", "/events", ({ url }) => {
    const q = url.searchParams;
    if (q.has("last")) return json(db.events.latest({ projectId: q.get("project") ?? undefined, limit: Math.min(num(q.get("last"), 50), 1000) }));
    return json(
      db.events.after(num(q.get("after"), 0), {
        projectId: q.get("project") ?? undefined,
        limit: Math.min(num(q.get("limit"), 200), 1000),
      }),
    );
  });

  route("GET", "/events/stream", ({ req, url, server }) => {
    const projectId = url.searchParams.get("project") ?? undefined;
    let last = num(req.headers.get("last-event-id") ?? url.searchParams.get("after"), db.events.lastSeq());
    server?.timeout(req, 0);
    const enc = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (e: FactoryEvent) => {
          if (e.seq <= last || (projectId && e.projectId !== projectId)) return;
          last = e.seq;
          controller.enqueue(enc.encode(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`));
        };
        // Subscribe, then replay: both happen before any new event can be sent, and `last` drops repeats.
        const unsubscribe = log.subscribe(send);
        for (;;) {
          const batch = db.events.after(last, { projectId, limit: 500 });
          if (!batch.length) break;
          batch.forEach(send);
        }
        const ping = setInterval(() => controller.enqueue(enc.encode(": ping\n\n")), 15_000);
        cleanup = () => {
          unsubscribe();
          clearInterval(ping);
        };
        req.signal.addEventListener("abort", () => {
          cleanup();
          try {
            controller.close();
          } catch {}
        });
      },
      cancel: () => cleanup(),
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
    });
  });

  o.extra?.((method, pattern, fn, open) => route(method, pattern, fn, open));

  route("POST", "/daemon/stop", () => {
    setTimeout(o.onStop, 10);
    return json({ ok: true });
  });

  return async (req, server) => {
    const url = new URL(req.url);
    const path = url.pathname.split("/").filter(Boolean);
    let pathMatched = false;
    for (const r of routes) {
      const params = match(r.parts, path);
      if (!params) continue;
      pathMatched = true;
      if (r.method !== req.method) continue;
      if (!r.open && !authorized(req, o.secret)) return json({ error: "unauthorized" }, 401);
      try {
        return await r.fn({ req, url, params, server });
      } catch (err) {
        if (err instanceof HttpError) return json({ error: err.message }, err.status);
        if (err instanceof SettingsError) return json({ error: err.message }, 400);
        console.error(`${req.method} ${url.pathname}:`, err);
        return json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }
    return pathMatched ? json({ error: "method not allowed" }, 405) : json({ error: "not found" }, 404);
  };
}

export function listen(port: number, handler: Handler): Server<undefined> {
  return Bun.serve({ hostname: "127.0.0.1", port, fetch: (req, server) => handler(req, server) });
}
