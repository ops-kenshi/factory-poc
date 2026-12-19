// factory-stack: the one factory command a run may call (docs/WORK_ORDERS.md "Blockers"). A work you let go on while
// the works it builds on are separate branches in review (Work.stacks) starts from one of them; its Development run
// gets a script in its folder that asks the daemon to merge the others into the work's branch. Factory does the git
// work. The script carries a key made from the daemon's secret and the run's id, so it can do only this, for this
// work, while this run is running; runs never get the daemon's own secret (cmd refuses inside a run).
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "@factory/db";
import { baseBranch, git } from "@factory/git";
import { toStack } from "./deps.ts";
import type { RouteFn } from "./server.ts";

export const STACK_SCRIPT = "factory-stack";

export const runKey = (secret: string, runId: string) => new Bun.CryptoHasher("sha256", secret).update(`stack:${runId}`).digest("hex");

const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const text = (body: string, status = 200) => new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

// Writes the script into the run's folder; returns its path.
export function writeStackScript(dir: string, url: string, runId: string, key: string): string {
  const path = join(dir, STACK_SCRIPT);
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      "# Merges the branches this work builds on into its own branch. Factory does the git work; this only asks it to.",
      `exec curl -sS --fail-with-body -X POST -H ${sq(`X-Run-Key: ${key}`)} ${sq(`${url}/runs/${runId}/stack`)}`,
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o700);
  return path;
}

export function stackRoutes(route: RouteFn, o: { db: Db; secret: string }): void {
  const { db } = o;
  route(
    "POST",
    "/runs/:id/stack",
    async ({ req, params }) => {
      const runId = params.id!;
      if (!same(req.headers.get("x-run-key") ?? "", runKey(o.secret, runId))) return text("Not allowed", 401);
      const run = db.jobs.run(runId);
      const job = run ? db.jobs.get(run.jobId) : null;
      if (!run || run.outcome !== "running" || job?.type !== "development" || !job.workId) return text("Only a running Development run can stack its work", 409);
      const w = db.works.get(job.workId);
      if (!w?.stacks || !w.worktreePath || !w.branch) return text("This work doesn't stack the works it builds on", 409);
      const project = db.projects.get(w.projectId)!;
      const root = project.repoPath;
      const base = db.settings.get(w.projectId).git.baseBranch || (await baseBranch(root)) || "main";
      const head = (await git(w.worktreePath, "rev-parse", "HEAD")).out.trim();
      const pending = await toStack(db, w, { root, base, head });
      if (!pending.length) return text(`Nothing to merge: ${w.branch} already holds the works it builds on.`);
      // Development's finish undoes commits made since the run began (head.txt): the merges are factory's, so the run
      // begins after them. Only when nothing else was committed before them.
      const started = join(run.dir, "head.txt");
      const moveStart = async () => {
        if (merged.length && existsSync(started) && readFileSync(started, "utf8").trim() === head) writeFileSync(started, (await git(w.worktreePath!, "rev-parse", "HEAD")).out.trim());
      };
      const merged: string[] = [];
      for (const on of pending) {
        const m = await git(w.worktreePath, "merge", "--no-edit", "-m", `Merge WO-${on.number}'s branch ${on.branch} (stacked by factory)`, `origin/${on.branch}`);
        if (!m.ok) {
          const files = (await git(w.worktreePath, "diff", "--name-only", "--diff-filter=U")).out.trim();
          await git(w.worktreePath, "merge", "--abort");
          await moveStart();
          return text(
            [
              ...merged,
              `Merging WO-${on.number}'s branch ${on.branch} conflicts${files ? ` in:\n${files}` : ":"}`,
              files ? "" : m.out.trim(),
              "Factory left the branch as it was before this merge.",
            ]
              .filter(Boolean)
              .join("\n"),
            409,
          );
        }
        merged.push(`Merged WO-${on.number}'s branch ${on.branch} into ${w.branch}.`);
      }
      await moveStart();
      return text(merged.join("\n"));
    },
    true,
  );
}
