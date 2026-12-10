// Every ClickUp write factory makes goes through `tracked`, which records it as a footprint, so a snapshot can be
// restored. Restoring undoes footprints with the plain API: those calls aren't footprints themselves.
import type { Api } from "@factory/clickup";
import { type Footprint, planRestore, type RestoreCheck, type RestoreOp, type RestoreResult } from "@factory/core";
import type { Db } from "@factory/db";

type Who = { projectId: string; workId?: string | null; jobId?: string | null; runId?: string | null };

export function tracked(api: Api, db: Db, who: Who) {
  return {
    // Sets a card's status, recording what it was. Nothing happens (and nothing is recorded) when it's there already.
    async setStatus(cardId: string, status: string): Promise<boolean> {
      const live = (await api.getTask(cardId)).status?.status ?? null;
      if (live !== null && live.toLowerCase() === status.toLowerCase()) return false;
      await api.setStatus(cardId, status);
      db.footprints.record({ ...who, cardId, kind: "status", target: "status", before: live, after: status });
      return true;
    },

    async addComment(cardId: string, text: string): Promise<string> {
      const { id } = await api.addComment(cardId, text);
      db.footprints.record({ ...who, cardId, kind: "comment.create", target: String(id), before: null, after: text });
      return String(id);
    },

    async updateComment(cardId: string, commentId: string, text: string): Promise<void> {
      const old = (await api.getComments(cardId)).find((c) => String(c.id) === commentId)?.comment_text ?? null;
      await api.updateComment(commentId, text);
      db.footprints.record({ ...who, cardId, kind: "comment.edit", target: commentId, before: old, after: text });
    },
  };
}

// The restore plan for `footprints`, each operation checked against ClickUp as it is now: one task read per card with
// a status to set, one comment read per card with comments to touch.
export async function checkRestore(api: Api, footprints: Footprint[]): Promise<{ checks: RestoreCheck[]; settled: string[]; footprints: number }> {
  const plan = planRestore(footprints);
  const statuses = new Map<string, Promise<string | null>>();
  const comments = new Map<string, Promise<Map<string, string>>>();
  const status = (card: string) => {
    if (!statuses.has(card)) statuses.set(card, api.getTask(card).then((t) => t.status?.status ?? null));
    return statuses.get(card)!;
  };
  const commentsOf = (card: string) => {
    if (!comments.has(card)) comments.set(card, api.getComments(card).then((cs) => new Map(cs.map((c) => [String(c.id), c.comment_text]))));
    return comments.get(card)!;
  };
  const checks = await Promise.all(
    plan.ops.map(async (op): Promise<RestoreCheck> => {
      if (op.kind === "status") {
        const live = await status(op.cardId);
        if (live !== null && live.toLowerCase() === op.to.toLowerCase()) return { ...op, state: "done", live };
        return { ...op, state: live !== null && live.toLowerCase() === op.expect.toLowerCase() ? "ok" : "conflict", live };
      }
      const live = (await commentsOf(op.cardId)).get(op.commentId);
      if (live === undefined) return { ...op, state: "gone", live: null };
      if (op.kind === "text" && live === op.to) return { ...op, state: "done", live };
      return { ...op, state: live === op.expect ? "ok" : "conflict", live };
    }),
  );
  return { checks, settled: plan.settled, footprints: plan.footprints };
}

// Restores: checks every operation again, applies those that are ok and the conflicts in `overwrite`, and marks the
// footprints of what's now undone (applied, already done, or gone). Skipped conflicts stay, for a later restore.
export async function restore(api: Api, db: Db, footprints: Footprint[], overwrite: string[]): Promise<RestoreResult> {
  const { checks, settled } = await checkRestore(api, footprints);
  const result: RestoreResult = { applied: [], skipped: [], gone: [], failed: [] };
  const undone = [...settled];
  for (const c of checks) {
    if (c.state === "gone" || c.state === "done") {
      result.gone.push(c.id);
      undone.push(...c.footprints);
      continue;
    }
    if (c.state === "conflict" && !overwrite.includes(c.id)) {
      result.skipped.push(c.id);
      continue;
    }
    try {
      await apply(api, c);
      result.applied.push(c.id);
      undone.push(...c.footprints);
    } catch (err) {
      result.failed.push({ id: c.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  db.footprints.markUndone(undone);
  return result;
}

function apply(api: Api, op: RestoreOp): Promise<unknown> {
  switch (op.kind) {
    case "status":
      return api.setStatus(op.cardId, op.to);
    case "delete":
      return api.deleteComment(op.commentId);
    case "text":
      return api.updateComment(op.commentId, op.to);
  }
}
