// Cleaning up after a work (docs/WORK_ORDERS.md "Cleaning up"): the pr-check job looks at delivered works' PRs and
// reports the ones merged or closed; the cleanup job runs the worktree teardown, then removes the work's worktree and
// its local branch. The branch on origin is left alone (the PR and works stacked on it point there). The dispatcher
// decides when each runs; these only do it.
import type { Db } from "@factory/db";
import { prState } from "@factory/gh";
import { git, removeWorktree } from "@factory/git";
import { existsSync } from "node:fs";
import { toolDirs, toolEnv } from "./commands.ts";
import type { JobHandler } from "./runner.ts";

type ShellHandler = Extract<JobHandler, { kind: "shell" }>;

export function cleanupHandlers(ctx: { db: Db; gh: string | null }): Record<"pr-check" | "cleanup", ShellHandler> {
  return {
    "pr-check": {
      kind: "shell",
      async run(job) {
        const project = ctx.db.projects.get(job.projectId);
        if (!project) return { ok: false, error: "The project is gone" };
        if (!ctx.gh) return { ok: false, error: "gh isn't on the daemon's PATH, so PRs can't be looked at" };
        const watched = ctx.db.works.list(project.id).filter((w) => w.status === "delivered" && w.prUrl && !w.prClosedAt && !w.cleanedAt);
        const closed: { id: string; state: "MERGED" | "CLOSED" }[] = [];
        for (const w of watched) {
          const state = await prState(ctx.gh, project.repoPath, w.prUrl!);
          if (state === "MERGED" || state === "CLOSED") closed.push({ id: w.id, state });
        }
        return {
          ok: true,
          events: closed.map((c) => ({ kind: "work.pr_closed", source: "runner", workId: c.id, payload: { state: c.state } })),
          summary: { looked: watched.length, closed: closed.length },
        };
      },
    },

    cleanup: {
      kind: "shell",
      async run(job) {
        const work = job.workId ? ctx.db.works.get(job.workId) : null;
        const project = ctx.db.projects.get(job.projectId);
        if (!work || !project) return { ok: false, error: "The work or its project is gone" };
        const root = project.repoPath;
        const settings = ctx.db.settings.get(project.id);
        const branch = work.branch ?? "";
        const steps: string[] = [];
        if (work.worktreePath && existsSync(work.worktreePath)) {
          const done = await removeWorktree(root, work.worktreePath, { teardown: settings.worktree.teardown, env: toolEnv(toolDirs(settings.agent.path)), branch });
          const removal = done.find((s) => s.name === "git worktree remove");
          if (existsSync(work.worktreePath)) return { ok: false, error: `Couldn't remove the worktree ${work.worktreePath}:\n${removal?.output ?? ""}` };
          steps.push(...done.map((s) => `${s.name}: ${s.ok ? "ok" : `failed\n${s.output}`}`));
        }
        if (branch && (await git(root, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`)).ok) {
          const d = await git(root, "branch", "-D", branch);
          if (!d.ok) return { ok: false, error: `Couldn't delete the local branch ${branch}:\n${d.out}` };
          steps.push(`delete branch ${branch}: ok`);
        }
        return { ok: true, events: [{ kind: "work.cleaned_up", source: "runner", workId: work.id, payload: { steps } }], summary: { steps } };
      },
    },
  };
}
