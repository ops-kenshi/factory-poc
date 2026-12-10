import { expect, test } from "bun:test";
import { openDb } from "./db.ts";

test("footprints keep their order; a snapshot's after() leaves out what's undone", () => {
  const db = openDb(":memory:");
  const p = db.projects.create({ name: "atlas", repoPath: "/tmp/atlas" });
  expect(db.footprints.head(p.id)).toBe(0);
  const a = db.footprints.record({ projectId: p.id, cardId: "c1", kind: "status", target: "status", before: "to do", after: "ai working", workId: "w" });
  const snap = db.footprints.snapshots.create({ projectId: p.id, name: "before", seq: db.footprints.head(p.id) });
  const b = db.footprints.record({ projectId: p.id, cardId: "c1", kind: "comment.create", target: "77", before: null, after: "PR link" });
  const c = db.footprints.record({ projectId: p.id, cardId: "c1", kind: "status", target: "status", before: "ai working", after: "review" });
  expect(snap).toMatchObject({ name: "before", seq: a.seq, auto: false });
  expect(db.footprints.list(p.id).map((f) => f.id)).toEqual([c.id, b.id, a.id]);
  expect(db.footprints.after(p.id, snap.seq).map((f) => f.id)).toEqual([b.id, c.id]);
  expect(db.footprints.after(p.id, snap.seq)[0]).toMatchObject({ before: null, after: "PR link", target: "77" });

  db.footprints.markUndone([b.id]);
  expect(db.footprints.after(p.id, snap.seq).map((f) => f.id)).toEqual([c.id]);
  expect(db.footprints.list(p.id)[1]!.undoneAt).not.toBeNull();

  const auto = db.footprints.snapshots.create({ projectId: p.id, name: "before go WO-1", seq: c.seq, auto: true, workId: "w" });
  expect(db.footprints.snapshots.list(p.id).map((s) => s.name)).toEqual(["before go WO-1", "before"]);
  db.footprints.snapshots.remove(auto.id);
  expect(db.footprints.snapshots.get(auto.id)).toBeNull();
});

test("tagged: factory's last change to a card's tag, unless undone", () => {
  const db = openDb(":memory:");
  const p = db.projects.create({ name: "p", repoPath: "/r" });
  expect(db.footprints.tagged(p.id, "a", "needs more info")).toBe(false);
  const add = db.footprints.record({ projectId: p.id, cardId: "a", kind: "tag.add", target: "tag:needs more info", before: "off", after: "on" });
  expect(db.footprints.tagged(p.id, "a", "Needs More Info")).toBe(true);
  db.footprints.markUndone([add.id]);
  expect(db.footprints.tagged(p.id, "a", "needs more info")).toBe(false);
  db.footprints.record({ projectId: p.id, cardId: "a", kind: "tag.add", target: "tag:needs more info", before: "off", after: "on" });
  db.footprints.record({ projectId: p.id, cardId: "a", kind: "tag.remove", target: "tag:needs more info", before: "on", after: "off" });
  expect(db.footprints.tagged(p.id, "a", "needs more info")).toBe(false);
});
