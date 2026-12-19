// The knowledge store (core/src/knowledge.ts). Every change to an entry goes through `write`, which keeps the entry and
// its history in step; nothing is ever deleted.
import type { Database } from "bun:sqlite";
import {
  contentOf,
  type KnowledgeActor,
  type KnowledgeChange,
  type KnowledgeContent,
  type KnowledgeDraft,
  type KnowledgeEntry,
  type KnowledgeUsage,
  planKnowledgeRestore,
  type KnowledgeRestoreStep,
  sameContent,
  SETTING_KEYS,
  type Settings,
  settingContent,
  settingEntryId,
  settingKeyOf,
  settingValue,
  withSetting,
} from "@factory/core";
import type { settingsRepo } from "./settings.ts";

type EntryRow = {
  id: string;
  project_id: string | null;
  content_json: string;
  created_by: KnowledgeActor;
  seen: number;
  created_at: number;
  updated_at: number;
  reviewed_at: number | null;
};
type ChangeRow = {
  seq: number;
  id: string;
  entry_id: string;
  project_id: string | null;
  action: KnowledgeChange["action"];
  actor: KnowledgeActor;
  reason: string;
  before_json: string | null;
  after_json: string;
  state: KnowledgeChange["state"];
  work_id: string | null;
  run_id: string | null;
  at: number;
};

const toEntry = (r: EntryRow): KnowledgeEntry => ({
  ...(JSON.parse(r.content_json) as KnowledgeContent),
  id: r.id,
  projectId: r.project_id,
  createdBy: r.created_by,
  seen: r.seen,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  reviewedAt: r.reviewed_at,
});
const toChange = (r: ChangeRow): KnowledgeChange => ({
  seq: r.seq,
  id: r.id,
  entryId: r.entry_id,
  projectId: r.project_id,
  action: r.action,
  actor: r.actor,
  reason: r.reason,
  before: r.before_json === null ? null : JSON.parse(r.before_json),
  after: JSON.parse(r.after_json),
  state: r.state,
  workId: r.work_id,
  runId: r.run_id,
  at: r.at,
});

// The entry isn't as it was when the change was made.
export class KnowledgeConflict extends Error {}

type Who = { actor: KnowledgeActor; workId?: string | null; runId?: string | null };

export function knowledgeRepo(sqlite: Database, settings: ReturnType<typeof settingsRepo>) {
  const get = (id: string): KnowledgeEntry | null => {
    const r = sqlite.query<EntryRow, [string]>("SELECT * FROM knowledge WHERE id = ?").get(id);
    return r ? toEntry(r) : null;
  };
  const getChange = (id: string): KnowledgeChange | null => {
    const r = sqlite.query<ChangeRow, [string]>("SELECT * FROM knowledge_changes WHERE id = ?").get(id);
    return r ? toChange(r) : null;
  };
  // One scope's history, newest first. null: global.
  const changes = (projectId: string | null, o: { limit?: number } = {}): KnowledgeChange[] =>
    sqlite
      .query<ChangeRow, [string | null, number]>("SELECT * FROM knowledge_changes WHERE project_id IS ? ORDER BY seq DESC LIMIT ?")
      .all(projectId, o.limit ?? -1)
      .map(toChange);

  // Adds a row to the history.
  const record = (d: KnowledgeDraft & { entryId: string }, who: Who, now: number): KnowledgeChange => {
    const id = Bun.randomUUIDv7();
    sqlite
      .query(
        `INSERT INTO knowledge_changes(id, entry_id, project_id, action, actor, reason, before_json, after_json, state, work_id, run_id, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        d.entryId,
        d.projectId,
        d.action,
        who.actor,
        d.reason,
        d.before ? JSON.stringify(contentOf(d.before)) : null,
        JSON.stringify(contentOf(d.after)),
        d.proposed ? "proposed" : "applied",
        who.workId ?? null,
        who.runId ?? null,
        now,
      );
    return getChange(id)!;
  };

  // Writes a change. Applied: the entry gets its new content (a setting, its new value), unless it's no longer as
  // `before` says.
  const write = (d: KnowledgeDraft, who: Who, now = Date.now()): KnowledgeChange =>
    sqlite.transaction(() => {
      const entryId = d.entryId ?? Bun.randomUUIDv7();
      if (!d.proposed) {
        const key = settingKeyOf(entryId);
        const live = key && d.projectId ? settingContent(key, settingValue(settings.get(d.projectId), key)) : get(entryId);
        if (!sameContent(live, d.before)) throw new KnowledgeConflict("It changed since this was proposed");
        if (key && d.projectId) settings.put(d.projectId, withSetting(settings.get(d.projectId), key, d.after.body));
        else {
          sqlite
            .query(
              `INSERT INTO knowledge(id, project_id, kind, content_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET content_json = excluded.content_json, updated_at = excluded.updated_at`,
            )
            .run(entryId, d.projectId, d.after.kind, JSON.stringify(contentOf(d.after)), who.actor, now, now);
        }
      }
      return record({ ...d, entryId }, who, now);
    })();

  const decide = (id: string, state: "approved" | "rejected") => sqlite.query("UPDATE knowledge_changes SET state = ? WHERE id = ? AND state = 'proposed'").run(state, id);

  return {
    get,
    getChange,
    changes,
    write,

    // The global entries and a project's, archived ones too. null: only the global ones.
    list(projectId: string | null): KnowledgeEntry[] {
      return sqlite
        .query<EntryRow, [string | null]>("SELECT * FROM knowledge WHERE project_id IS NULL OR project_id = ? ORDER BY updated_at DESC, rowid DESC")
        .all(projectId)
        .map(toEntry);
    },

    // What one run changed, oldest first.
    ofRun(runId: string): KnowledgeChange[] {
      return sqlite.query<ChangeRow, [string]>("SELECT * FROM knowledge_changes WHERE run_id = ? ORDER BY seq").all(runId).map(toChange);
    },

    // What waits for you, of the global scope and a project's. Oldest first.
    proposed(projectId: string | null): KnowledgeChange[] {
      return sqlite
        .query<ChangeRow, [string | null]>("SELECT * FROM knowledge_changes WHERE state = 'proposed' AND (project_id IS NULL OR project_id = ?) ORDER BY seq")
        .all(projectId)
        .map(toChange);
    },

    // Applies a proposed change, keeping who made it. Throws KnowledgeConflict when the entry changed since.
    approve(c: KnowledgeChange, now = Date.now()): KnowledgeChange {
      return sqlite.transaction(() => {
        if (!decide(c.id, "approved").changes) throw new KnowledgeConflict("It was decided already");
        return write({ ...c, proposed: false }, c, now);
      })();
    },

    reject(id: string): void {
      decide(id, "rejected");
    },

    // What's proposed or was turned down, of the global scope and a project's, newest first: not to be proposed again.
    decided(projectId: string | null, limit = 100): KnowledgeChange[] {
      return sqlite
        .query<ChangeRow, [string | null, number]>(
          "SELECT * FROM knowledge_changes WHERE state IN ('proposed', 'rejected') AND (project_id IS NULL OR project_id = ?) ORDER BY seq DESC LIMIT ?",
        )
        .all(projectId, limit)
        .map(toChange);
    },

    // You changed a project's settings: those factory may change too go in the history, so a restore knows about it.
    settingsSaved(projectId: string, before: Settings, after: Settings, now = Date.now()): number {
      const changed = SETTING_KEYS.filter((k) => settingValue(before, k) !== settingValue(after, k));
      for (const k of changed) {
        record({ entryId: settingEntryId(k), projectId, action: "edit", before: settingContent(k, settingValue(before, k)), after: settingContent(k, settingValue(after, k)), reason: "", proposed: false }, { actor: "user" }, now);
      }
      return changed.length;
    },

    restorePlan: (projectId: string | null, seq: number): KnowledgeRestoreStep[] => planKnowledgeRestore(changes(projectId), seq),

    // Puts a scope back as it was at `seq`, as new changes.
    restore(projectId: string | null, seq: number, now = Date.now()): number {
      return sqlite.transaction(() => {
        const steps = planKnowledgeRestore(changes(projectId), seq);
        for (const s of steps) write({ entryId: s.entryId, projectId, action: "restore", before: s.from, after: s.to, reason: "", proposed: false }, { actor: "user" }, now);
        return steps.length;
      })();
    },

    seen(ids: string[]): void {
      const q = sqlite.query("UPDATE knowledge SET seen = seen + 1 WHERE id = ?");
      for (const id of ids) q.run(id);
    },

    reviewed(ids: string[], now = Date.now()): void {
      const q = sqlite.query("UPDATE knowledge SET reviewed_at = ? WHERE id = ?");
      for (const id of ids) q.run(now, id);
    },

    // A run was given these entries.
    give(runId: string, ids: string[], now = Date.now()): void {
      const q = sqlite.query("INSERT OR IGNORE INTO knowledge_uses(entry_id, run_id, at) VALUES (?, ?, ?)");
      for (const id of ids) q.run(id, runId, now);
    },

    // A run called a script it was given.
    called(runId: string, id: string): void {
      sqlite.query("UPDATE knowledge_uses SET called = 1 WHERE run_id = ? AND entry_id = ?").run(runId, id);
    },

    givenTo(runIds: string[]): string[] {
      const q = sqlite.query<{ entry_id: string }, [string]>("SELECT entry_id FROM knowledge_uses WHERE run_id = ?");
      return [...new Set(runIds.flatMap((r) => q.all(r).map((x) => x.entry_id)))];
    },

    // How often each entry was used; those never given to a run aren't in it.
    usage(): Map<string, KnowledgeUsage> {
      const rows = sqlite
        .query<{ entry_id: string; given: number; called: number; last: number }, []>(
          "SELECT entry_id, COUNT(*) AS given, SUM(called) AS called, MAX(at) AS last FROM knowledge_uses GROUP BY entry_id",
        )
        .all();
      return new Map(rows.map((r) => [r.entry_id, { given: r.given, called: r.called, lastGivenAt: r.last }]));
    },
  };
}
