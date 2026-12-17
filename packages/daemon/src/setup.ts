// What onboarding (and the settings page) asks the daemon, so the TUI never talks to ClickUp or git itself.
//
//   GET   /setup/clickup/teams
//   GET   /setup/clickup/teams/:id/spaces
//   GET   /setup/clickup/spaces/:id/folders
//   GET   /setup/clickup/folders/:id/statuses?lists=a,b   statuses in board order + a first guess per step
//   POST  /setup/repo/inspect {path}                        root, remote, base branch, test command guess
//   POST  /setup/repo/clone-plan {url, folder}              whether folder is empty, or what clearing it would move
//   POST  /setup/repo/clone {url, path, clear?}             clones into path; with clear, its things are moved aside
//   POST  /setup/worktree/try {repoPath, worktree, base?, path?}   a throwaway worktree, timed, then removed
import { type ClickUp, TokenError } from "@factory/clickup";
import { guessStatuses } from "@factory/core";
import { baseRef, clonePlan, cloneRepo, inspectRepo, RepoError, tryWorktree } from "@factory/git";
import { toolDirs, toolEnv } from "./commands.ts";
import { body, HttpError, json, type RouteFn } from "./server.ts";

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `${name} is required`);
  return v.trim();
};

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);

// `protect`: folders a clone never clears (or any folder holding one); `holdIn`: where cleared things go.
export function setupRoutes(route: RouteFn, clickup: () => Promise<ClickUp>, o: { protect: () => string[]; holdIn: string }): void {
  // ClickUp calls: a missing token or a refusal is the daemon's upstream failing (502), with its message.
  const cu = async <T>(fn: (c: ClickUp) => Promise<T>): Promise<Response> => {
    try {
      return json(await fn(await clickup()));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new HttpError(502, err instanceof TokenError ? `${message}. Run \`just preflight\` to set the token.` : message);
    }
  };
  const repo = async <T>(fn: () => Promise<T>): Promise<Response> => {
    try {
      return json(await fn());
    } catch (err) {
      if (err instanceof RepoError) throw new HttpError(400, err.message);
      throw err;
    }
  };

  route("GET", "/setup/clickup/teams", () => cu((c) => c.hierarchy.teams()));
  route("GET", "/setup/clickup/teams/:id/spaces", ({ params }) => cu((c) => c.hierarchy.spaces(params.id!)));
  route("GET", "/setup/clickup/spaces/:id/folders", ({ params }) => cu((c) => c.hierarchy.folders(params.id!)));
  route("GET", "/setup/clickup/folders/:id/statuses", ({ params, url }) =>
    cu(async (c) => {
      const lists = url.searchParams.get("lists")?.split(",").filter(Boolean);
      const r = await c.hierarchy.folderStatuses(params.id!, lists);
      return { ...r, guess: guessStatuses(r.statuses.map((s) => s.status)) };
    }),
  );

  route("POST", "/setup/repo/inspect", async ({ req }) => {
    const b = await body(req);
    return repo(() => inspectRepo(str(b.path, "path")));
  });

  route("POST", "/setup/repo/clone-plan", async ({ req }) => {
    const b = await body(req);
    return repo(async () => clonePlan(str(b.folder, "folder"), { protect: o.protect(), holdIn: o.holdIn }));
  });

  route("POST", "/setup/repo/clone", async ({ req }) => {
    const b = await body(req);
    return repo(() => cloneRepo(str(b.url, "url"), str(b.path, "path"), { clear: b.clear === true, holdIn: o.holdIn, protect: o.protect() }));
  });

  route("POST", "/setup/worktree/try", async ({ req }) => {
    const b = await body(req);
    const w = (typeof b.worktree === "object" && b.worktree !== null ? b.worktree : {}) as Record<string, unknown>;
    return repo(async () => {
      const info = await inspectRepo(str(b.repoPath, "repoPath"));
      const branch = typeof b.base === "string" && b.base ? b.base : info.baseBranch;
      const base = branch ? await baseRef(info.root, branch) : undefined;
      return tryWorktree(info.root, {
        dir: typeof w.dir === "string" ? w.dir : "",
        copy: strings(w.copy),
        setup: typeof w.setup === "string" ? w.setup : "",
        teardown: typeof w.teardown === "string" ? w.teardown : "",
        env: toolEnv(toolDirs(strings(b.path))),
        base,
      });
    });
  });
}
