import { expect, test } from "bun:test";
import { type Footprint, planRestore } from "./footprints.ts";

let seq = 0;
const fp = (cardId: string, kind: Footprint["kind"], target: string, before: string | null, after: string | null): Footprint => ({
  id: `f${++seq}`,
  projectId: "p",
  seq,
  cardId,
  kind,
  target,
  before,
  after,
  workId: null,
  jobId: null,
  runId: null,
  at: seq,
  undoneAt: null,
});

test("a status goes straight back to what it was before the first move", () => {
  const fs = [fp("a", "status", "status", "to do", "ready for ai"), fp("a", "status", "status", "ready for ai", "ai working"), fp("a", "status", "status", "ai working", "review")];
  const plan = planRestore(fs);
  expect(plan.ops).toEqual([{ id: "status:a", kind: "status", cardId: "a", to: "to do", expect: "review", footprints: fs.map((f) => f.id) }]);
  expect(plan.footprints).toBe(3);
});

test("a status moved away and back needs no request", () => {
  const fs = [fp("a", "status", "status", "review", "ai working"), fp("a", "status", "status", "ai working", "Review")];
  expect(planRestore(fs)).toMatchObject({ ops: [], settled: fs.map((f) => f.id) });
});

test("a comment factory made is deleted, whatever edits came after", () => {
  const fs = [fp("a", "comment.create", "c1", null, "PR: one"), fp("a", "comment.edit", "c1", "PR: one", "PR: two"), fp("a", "comment.edit", "c1", "PR: two", "PR: three")];
  expect(planRestore(fs).ops).toEqual([{ id: "delete:c1", kind: "delete", cardId: "a", commentId: "c1", expect: "PR: three", footprints: fs.map((f) => f.id) }]);
});

test("a comment factory only edited gets its first text back", () => {
  const fs = [fp("a", "comment.edit", "c9", "theirs", "mine"), fp("a", "comment.edit", "c9", "mine", "mine again")];
  expect(planRestore(fs).ops).toEqual([{ id: "text:c9", kind: "text", cardId: "a", commentId: "c9", to: "theirs", expect: "mine again", footprints: fs.map((f) => f.id) }]);
});

test("each card and comment gets its own operation, in any order of footprints", () => {
  const fs = [
    fp("a", "status", "status", "to do", "ai working"),
    fp("b", "status", "status", "to do", "ai working"),
    fp("a", "comment.create", "c1", null, "PR"),
    fp("a", "status", "status", "ai working", "review"),
  ];
  const plan = planRestore([...fs].reverse());
  expect(plan.ops.map((o) => o.id).sort()).toEqual(["delete:c1", "status:a", "status:b"]);
  expect(plan.ops.find((o) => o.id === "status:a")).toMatchObject({ to: "to do", expect: "review" });
});

test("a tag factory added is taken off; added and removed again needs no request", () => {
  const add = fp("a", "tag.add", "tag:needs more info", "off", "on");
  expect(planRestore([add]).ops).toEqual([{ id: "tag:a:needs more info", kind: "tag", cardId: "a", tag: "needs more info", to: "off", expect: "on", footprints: [add.id] }]);
  const off = fp("a", "tag.remove", "tag:needs more info", "on", "off");
  expect(planRestore([add, off])).toMatchObject({ ops: [], settled: [add.id, off.id] });
  // A tag factory took off goes back on.
  expect(planRestore([fp("b", "tag.remove", "tag:x", "on", "off")]).ops[0]).toMatchObject({ kind: "tag", to: "on", expect: "off" });
});
