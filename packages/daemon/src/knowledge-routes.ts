// The knowledge store over HTTP (docs/KNOWLEDGE.md). A scope is "global" or a project's id.
//
//   GET    /knowledge?project=            the global entries and the project's, presets and archived ones too, with how
//                                         often each was used; and what waits for you (KnowledgeList)
//   POST   /knowledge {scope, kind, title, summary?, body, jobs?, reason?}   a new entry, pinned unless told otherwise
//   PATCH  /knowledge/:id {title?, summary?, body?, jobs?, pinned?, archived?, reason?}
//   GET    /knowledge/changes?scope=&limit=   the history, newest first
//   GET    /runs/:id/learned                  what a learn run changed and confirmed (RunLearned)
//   POST   /knowledge/changes/:id/approve     409 when what it changes isn't as it was any more
//   POST   /knowledge/changes/:id/reject
//   POST   /knowledge/restore/plan {scope, seq}   what a restore to that change would do
//   POST   /knowledge/restore {scope, seq}
//   POST   /knowledge/prune {scope}
import {
  AGENT_JOBS,
  type AgentJob,
  contentOf,
  contentProblems,
  KNOWLEDGE_KINDS,
  type KnowledgeAction,
  type KnowledgeContent,
  type KnowledgeEntry,
  type KnowledgeList,
  type RunLearned,
  sameContent,
  settingChanges,
  type Settings,
  settingKeyOf,
} from "@factory/core";
import { type Db, KnowledgeConflict } from "@factory/db";
import { dbSnapshot } from "./dispatcher.ts";
import type { EventLog } from "./event-log.ts";
import { presets } from "./knowledge.ts";
import { body, HttpError, json, type RouteFn } from "./server.ts";

const UNUSED = { given: 0, called: 0, lastGivenAt: null };

export function knowledgeRoutes(route: RouteFn, o: { db: Db; log: EventLog }): void {
  const { db, log } = o;
  const scope = (v: unknown): string | null => {
    if (v === "global") return null;
    if (typeof v !== "string" || !db.projects.get(v)) throw new HttpError(404, "No such project");
    return v;
  };
  const changed = (projectId: string | null, payload: Record<string, unknown>) => log.append({ kind: "knowledge.changed", source: "api", projectId, payload });
  const settingsOf = (projectId: string | null) => (projectId ? db.settings.get(projectId) : null);
  const settingsChanged = (projectId: string | null, entryIds: string[], before: Settings | null) => {
    const sections = [...new Set(entryIds.flatMap((id) => settingKeyOf(id)?.split(".")[0] ?? []))];
    if (projectId && before && sections.length) log.append({ kind: "settings.changed", source: "api", projectId, payload: { sections, changes: settingChanges(before, db.settings.get(projectId)) } });
  };
  const guarded = <T>(fn: () => T): T => {
    try {
      return db.tx(fn);
    } catch (err) {
      if (err instanceof KnowledgeConflict) throw new HttpError(409, err.message);
      throw err;
    }
  };
  const reasonOf = (b: Record<string, unknown>): string => {
    if (b.reason === undefined) return "";
    if (typeof b.reason !== "string" || b.reason.length > 400) throw new HttpError(400, "reason must be text of at most 400 characters");
    return b.reason.trim();
  };
  // `b`'s fields over `base`, checked.
  const content = (b: Record<string, unknown>, base: KnowledgeContent, projectId: string | null): KnowledgeContent => {
    const next = contentOf(base);
    for (const k of ["title", "summary", "body"] as const) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== "string") throw new HttpError(400, `${k} must be text`);
      next[k] = b[k].trim();
    }
    for (const k of ["pinned", "archived"] as const) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== "boolean") throw new HttpError(400, `${k} must be true or false`);
      next[k] = b[k];
    }
    if (b.jobs !== undefined) {
      if (!Array.isArray(b.jobs) || b.jobs.some((j) => !AGENT_JOBS.includes(j as AgentJob))) throw new HttpError(400, `jobs must be some of ${AGENT_JOBS.join(", ")}`);
      next.jobs = AGENT_JOBS.filter((j) => (b.jobs as unknown[]).includes(j));
    }
    const problems = contentProblems(next, projectId);
    if (problems.length) throw new HttpError(400, problems.join("; "));
    return next;
  };

  route("GET", "/knowledge", ({ url }) => {
    const p = url.searchParams.get("project");
    const projectId = p ? scope(p) : null;
    const usage = db.knowledge.usage();
    return json({
      entries: [...db.knowledge.list(projectId), ...presets()].map((e) => ({ ...e, usage: usage.get(e.id) ?? UNUSED })),
      proposed: db.knowledge.proposed(projectId),
    } satisfies KnowledgeList);
  });

  route("POST", "/knowledge", async ({ req }) => {
    const b = await body(req);
    const projectId = scope(b.scope);
    const kind = KNOWLEDGE_KINDS.find((k) => k === b.kind);
    if (!kind) throw new HttpError(400, `kind must be one of ${KNOWLEDGE_KINDS.join(", ")}`);
    const after = content(b, { kind, title: "", summary: "", body: "", jobs: [], pinned: true, archived: false }, projectId);
    const c = guarded(() => {
      const c = db.knowledge.write({ entryId: null, projectId, action: "add", before: null, after, reason: reasonOf(b), proposed: false }, { actor: "user" });
      changed(projectId, { entryId: c.entryId, action: c.action });
      return c;
    });
    return json(db.knowledge.get(c.entryId), 201);
  });

  route("PATCH", "/knowledge/:id", async ({ req, params }) => {
    const id = params.id!;
    if (id.startsWith("preset:")) throw new HttpError(409, "A preset is changed in factory's repo: packages/daemon/prompts");
    const entry = db.knowledge.get(id);
    if (!entry) throw new HttpError(404, "No such entry");
    const b = await body(req);
    const reason = reasonOf(b);
    const after = content(b, entry, entry.projectId);
    if (sameContent(entry, after)) return json(entry);
    guarded(() => {
      db.knowledge.write({ entryId: id, projectId: entry.projectId, action: actionOf(entry, after), before: contentOf(entry), after, reason, proposed: false }, { actor: "user" });
      changed(entry.projectId, { entryId: id, action: actionOf(entry, after) });
    });
    return json(db.knowledge.get(id));
  });

  route("GET", "/knowledge/changes", ({ url }) => {
    const limit = Math.min(1000, Number(url.searchParams.get("limit") ?? 200) || 200);
    return json(db.knowledge.changes(scope(url.searchParams.get("scope")), { limit }));
  });

  route("GET", "/runs/:id/learned", ({ params }) => {
    const all = db.knowledge.ofRun(params.id!);
    // Approving a proposal writes an applied change from the same run: the proposal (now approved) stands for both.
    const approved = new Set(all.filter((c) => c.state === "approved").map((c) => c.after.title));
    const changes = all.filter((c) => !(c.state === "applied" && approved.has(c.after.title)));
    const row = db.sqlite.query<{ payload_json: string }, [string]>("SELECT payload_json FROM events WHERE run_id = ? AND kind = 'knowledge.proposed' ORDER BY seq DESC LIMIT 1").get(params.id!);
    const ids = ((row ? (JSON.parse(row.payload_json) as { output?: { confirm?: unknown } }).output?.confirm : null) ?? []) as unknown[];
    const confirmed = ids.flatMap((id) => {
      const e = typeof id === "string" ? db.knowledge.get(id) : null;
      return e ? [{ id: e.id, title: e.title }] : [];
    });
    return json({ changes, confirmed } satisfies RunLearned);
  });

  const proposal = (id: string) => {
    const c = db.knowledge.getChange(id);
    if (!c) throw new HttpError(404, "No such change");
    if (c.state !== "proposed") throw new HttpError(409, `It's ${c.state} already`);
    return c;
  };
  route("POST", "/knowledge/changes/:id/approve", ({ params }) => {
    const c = proposal(params.id!);
    const applied = guarded(() => {
      const before = settingsOf(c.projectId);
      const applied = db.knowledge.approve(c);
      changed(c.projectId, { entryId: c.entryId, action: "approve" });
      settingsChanged(c.projectId, [c.entryId], before);
      return applied;
    });
    return json(applied);
  });
  route("POST", "/knowledge/changes/:id/reject", ({ params }) => {
    const c = proposal(params.id!);
    db.knowledge.reject(c.id);
    changed(c.projectId, { entryId: c.entryId, action: "reject" });
    return json({ ok: true });
  });

  const point = async (req: Request) => {
    const b = await body(req);
    if (typeof b.seq !== "number" || !Number.isInteger(b.seq) || b.seq < 0) throw new HttpError(400, "seq must be a change's number");
    return { projectId: scope(b.scope), seq: b.seq };
  };
  route("POST", "/knowledge/restore/plan", async ({ req }) => {
    const p = await point(req);
    return json(db.knowledge.restorePlan(p.projectId, p.seq));
  });
  route("POST", "/knowledge/restore", async ({ req }) => {
    const p = await point(req);
    const steps = guarded(() => {
      const before = settingsOf(p.projectId);
      const ids = db.knowledge.restorePlan(p.projectId, p.seq).map((s) => s.entryId);
      const steps = db.knowledge.restore(p.projectId, p.seq);
      if (steps) changed(p.projectId, { action: "restore", seq: p.seq, changes: steps });
      settingsChanged(p.projectId, ids, before);
      return steps;
    });
    return json({ changes: steps });
  });

  route("POST", "/knowledge/prune", async ({ req }) => {
    const projectId = scope((await body(req)).scope);
    const s = dbSnapshot(db).pruneScopes().find((x) => x.scope === (projectId ?? "global"));
    if (!s) throw new HttpError(409, "Add a project first");
    if (s.running) throw new HttpError(409, "It's being pruned already");
    if (!s.unpinned) throw new HttpError(409, "There's nothing to prune: every entry is pinned or archived");
    log.append({ kind: "knowledge.prune_requested", source: "api", projectId: s.projectId, payload: { scope: s.scope } });
    return json({ ok: true }, 202);
  });
}

function actionOf(before: KnowledgeEntry, after: KnowledgeContent): KnowledgeAction {
  if (before.archived !== after.archived) return after.archived ? "archive" : "bring-back";
  if (sameContent({ ...contentOf(before), pinned: after.pinned }, after)) return after.pinned ? "pin" : "unpin";
  return "edit";
}
