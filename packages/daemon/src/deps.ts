// Where a work's branch starts, given the works it builds on (docs/WORK_ORDERS.md "Blockers"):
//
// - every dependency merged: the base branch;
// - one left in review: its branch (the PR is stacked on it);
// - several in review: the one whose branch holds all the others (they're stacked), if there is one;
// - a dependency not delivered yet: waiting; several separate branches: blocked, unless you let the work stack them
//   (Work.stacks): then the one that holds the most others, with the rest in `stack` for its run to merge in.
//
// A dependency is merged when its branch is on the base branch, or its PR is merged (a squash merge leaves the branch
// off the base's history). Factory notes it, so it isn't asked again.
import type { Work } from "@factory/core";
import type { Db } from "@factory/db";
import { prState } from "@factory/gh";
import { git } from "@factory/git";

export type BaseChoice =
  // `ref`: what to branch from (origin/<branch>); `on`: the work it's stacked on.
  | { kind: "base"; branch: string; ref: string; on: Work | null; stack?: Work[] }
  | { kind: "waiting" | "blocked"; why: string };

const name = (w: Work) => `WO-${w.number}`;
const titled = (w: Work) => `${name(w)} (${w.title})`;
const list = (ws: Work[]) => ws.map(name).join(ws.length === 2 ? " and " : ", ");

// The dependencies not merged yet whose works aren't delivered, without git: what keeps a work from starting.
export function undelivered(db: Db, w: Work): { on: Work; reason: string }[] {
  return w.deps.flatMap((d) => {
    const on = db.works.get(d.workId);
    return on && !d.mergedAt && on.status !== "delivered" ? [{ on, reason: d.reason }] : [];
  });
}

export const waitingWhy = (w: Work, waits: { on: Work; reason: string }[]) =>
  `${name(w)} waits for ${waits.map(({ on, reason }) => `${titled(on)}${reason ? `, ${reason}` : ""}`).join("; ")} to be delivered`;

const has = async (root: string, ref: string) => (await git(root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`)).ok;
const isAncestor = async (root: string, a: string, b: string) => (await git(root, "merge-base", "--is-ancestor", a, b)).ok;

export async function resolveBase(db: Db, w: Work, o: { root: string; base: string; gh: string | null }): Promise<BaseChoice> {
  const waits = undelivered(db, w);
  if (waits.length) return { kind: "waiting", why: waitingWhy(w, waits) };
  const open = w.deps.filter((d) => !d.mergedAt).flatMap((d) => {
    const on = db.works.get(d.workId);
    return on ? [on] : [];
  });
  // One at a time: a branch gone from origin mustn't keep the others from updating.
  for (const ref of [o.base, ...open.flatMap((on) => (on.branch ? [on.branch] : []))]) await git(o.root, "fetch", "origin", ref);
  const baseRef = (await has(o.root, `origin/${o.base}`)) ? `origin/${o.base}` : o.base;

  const unmerged: Work[] = [];
  for (const on of open) {
    const ref = `origin/${on.branch}`;
    const there = on.branch ? await has(o.root, ref) : false;
    const merged = (there && (await isAncestor(o.root, ref, baseRef))) || (!!o.gh && !!on.prUrl && (await prState(o.gh, o.root, on.prUrl)) === "MERGED");
    if (merged) db.works.setDepMerged(w.id, on.id);
    else if (!there) return { kind: "waiting", why: `${titled(on)} is delivered, but its branch ${on.branch ?? "(none)"} isn't on origin` };
    else unmerged.push(on);
  }
  if (!unmerged.length) return { kind: "base", branch: o.base, ref: baseRef, on: null };
  for (const top of unmerged) {
    let holdsAll = true;
    for (const other of unmerged) if (other !== top && !(await isAncestor(o.root, `origin/${other.branch}`, `origin/${top.branch}`))) holdsAll = false;
    if (holdsAll) return { kind: "base", branch: top.branch!, ref: `origin/${top.branch}`, on: top };
  }
  if (w.stacks) {
    // The one holding the most others, then the newest.
    let top = unmerged[0]!;
    let held: Work[] = [];
    for (const cand of unmerged) {
      const inIt: Work[] = [];
      for (const other of unmerged) if (other !== cand && (await isAncestor(o.root, `origin/${other.branch}`, `origin/${cand.branch}`))) inIt.push(other);
      if (inIt.length > held.length || (inIt.length === held.length && cand.number > top.number)) [top, held] = [cand, inIt];
    }
    return { kind: "base", branch: top.branch!, ref: `origin/${top.branch}`, on: top, stack: unmerged.filter((x) => x !== top && !held.includes(x)) };
  }
  return { kind: "blocked", why: `${name(w)} needs ${list(unmerged)}, which are on separate branches still in review: merge all but one, or stack them on one another` };
}

// The branches a stacking work still has to merge in: its blockers in review whose branch isn't in `head` yet.
export async function toStack(db: Db, w: Work, o: { root: string; base: string; head: string }): Promise<Work[]> {
  const out: Work[] = [];
  for (const d of w.deps) {
    const on = db.works.get(d.workId);
    if (!on?.branch || d.mergedAt) continue;
    await git(o.root, "fetch", "origin", on.branch);
    const ref = `origin/${on.branch}`;
    if (!(await has(o.root, ref)) || (await isAncestor(o.root, ref, `origin/${o.base}`))) continue;
    if (!(await isAncestor(o.root, ref, o.head))) out.push(on);
  }
  return out;
}
