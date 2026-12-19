// Footprints: every change factory makes on ClickUp, in order, so a snapshot (a point in that order) can be restored by
// undoing what came after it. Restore never undoes a change someone else made since: each operation says what it
// expects ClickUp to show now, and a mismatch is a conflict for you to decide.

export type FootprintKind = "status" | "comment.create" | "comment.edit" | "tag.add" | "tag.remove";

export interface Footprint {
  id: string;
  projectId: string;
  // The order of all footprints; a snapshot is a seq.
  seq: number;
  cardId: string;
  kind: FootprintKind;
  // "status", the comment's id, or "tag:<name>".
  target: string;
  // What was there before (a status, a comment's text, "on"/"off" for a tag); null when factory created it.
  before: string | null;
  // What factory left.
  after: string | null;
  workId: string | null;
  jobId: string | null;
  runId: string | null;
  at: number;
  // When a restore undid it.
  undoneAt: number | null;
}

export interface SnapshotTag {
  id: string;
  projectId: string;
  name: string;
  // Restoring undoes the footprints after this seq.
  seq: number;
  // Made by factory before a go.
  auto: boolean;
  workId: string | null;
  createdAt: number;
}

// One request a restore makes. `expect`: what ClickUp should show now (what factory last left); `footprints`: the
// footprints it undoes.
export type RestoreOp =
  | { id: string; kind: "status"; cardId: string; to: string; expect: string; footprints: string[] }
  | { id: string; kind: "delete"; cardId: string; commentId: string; expect: string; footprints: string[] }
  | { id: string; kind: "text"; cardId: string; commentId: string; to: string; expect: string; footprints: string[] }
  | { id: string; kind: "tag"; cardId: string; tag: string; to: "on" | "off"; expect: "on" | "off"; footprints: string[] };

export interface RestorePlan {
  ops: RestoreOp[];
  // Footprints that cancel out (a status moved away and back): undone without a request.
  settled: string[];
  // How many footprints the plan covers.
  footprints: number;
}

const same = (a: string | null, b: string | null) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

// The final diff of `footprints` (those after a snapshot): per card and target, only the net change, like a PR's
// "files changed". A status goes straight back to what it was before the first move. A comment factory created is
// deleted, whatever edits came after. A comment factory only edited gets its first text back. A tag goes back on or
// off as it was.
export function planRestore(footprints: Footprint[]): RestorePlan {
  const groups = new Map<string, Footprint[]>();
  for (const f of [...footprints].sort((a, b) => a.seq - b.seq)) {
    const key = `${f.cardId}\u0000${f.target}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const ops: RestoreOp[] = [];
  const settled: string[] = [];
  for (const fs of groups.values()) {
    const first = fs[0]!;
    const last = fs.at(-1)!;
    const ids = fs.map((f) => f.id);
    if (first.target === "status") {
      if (first.before === null || same(first.before, last.after)) settled.push(...ids);
      else ops.push({ id: `status:${first.cardId}`, kind: "status", cardId: first.cardId, to: first.before, expect: last.after ?? "", footprints: ids });
      continue;
    }
    if (first.target.startsWith("tag:")) {
      const tag = first.target.slice(4);
      if (first.before === last.after || (first.before !== "on" && first.before !== "off")) settled.push(...ids);
      else ops.push({ id: `tag:${first.cardId}:${tag}`, kind: "tag", cardId: first.cardId, tag, to: first.before, expect: last.after === "on" ? "on" : "off", footprints: ids });
      continue;
    }
    const commentId = first.target;
    if (fs.some((f) => f.kind === "comment.create")) {
      ops.push({ id: `delete:${commentId}`, kind: "delete", cardId: first.cardId, commentId, expect: last.after ?? "", footprints: ids });
    } else if (first.before === null || first.before === last.after) settled.push(...ids);
    else ops.push({ id: `text:${commentId}`, kind: "text", cardId: first.cardId, commentId, to: first.before, expect: last.after ?? "", footprints: ids });
  }
  return { ops, settled, footprints: footprints.length };
}

// An operation checked against ClickUp now. ok: ClickUp shows what factory left. conflict: someone changed it since
// (`live` is what's there). gone: the comment was deleted already. done: it's back as it was already.
export type RestoreCheck = RestoreOp & { state: "ok" | "conflict" | "gone" | "done"; live: string | null };

export interface RestorePreview {
  snapshot: SnapshotTag;
  checks: RestoreCheck[];
  // Footprints that cancel out, undone without a request.
  settled: string[];
  footprints: number;
}

export interface RestoreResult {
  applied: string[];
  skipped: string[];
  gone: string[];
  failed: { id: string; error: string }[];
}

// POST /projects/:id/lists/:list/status: the list's cards and those not at `to` yet (`moves`). Applied: the snapshot
// made first, and the moves that failed.
export interface ListStatusResult {
  list: { id: string; name: string };
  to: string;
  cards: number;
  moves: { id: string; name: string; from: string }[];
  applied: boolean;
  snapshot: { id: string; name: string } | null;
  failed: { id: string; error: string }[];
}
