# Containerized runs (M8) and work cleanup

**Status (2026-12-19):** only the cleanup was built, adapted to host worktrees: a `pr-check` job every 10 minutes, then `cleanup` once the PR merges or closes or the work is cancelled, after its learn run. Containers are shelved. The org's managed settings force Claude Code's sandbox (`failIfUnavailable`), and bubblewrap can't make user namespaces in a Docker container on Colima. Under `--cap-drop ALL`, Bash and writes are refused. With seccomp and apparmor unconfined, the VM's `kernel.apparmor_restrict_unprivileged_userns` stops Claude from starting. The sections below are the plan as it was approved.

## Context

Two items from "Not in this build yet": finished works leave their worktree and branch behind, and every `claude -p` runs on the host in tmux, with nothing around it but Claude Code's own sandbox. You want both fixed, and containerization done the way your colleague did it (Ericktronics/software-factory: `docs/architecture.md`, `docs/decisions/container-orchestration.md`, `factory.ts`, `agent/runner.ts`, read from `main` on 2026-12-19).

What we take from it:
- A generic image based on `node:24-bookworm-slim`, with `git`, `ripgrep`, `uv` and Playwright Chromium, Claude Code pinned via npm, and a non-root `engineer` user. Projects install their own dependencies.
- **The speed-up:** one shared `factory-cache` volume at `/cache`, with `npm_config_cache=/cache/npm`, `UV_CACHE_DIR=/cache/uv` and `UV_PYTHON_INSTALL_DIR=/cache/python`. He measured `npm ci` at about 3 s warm vs about 12 s cold, and `uv sync` at 0.4 s vs 10 s.
- No host mounts. The repo goes in as a git bundle seeded into a named volume, and results come out as a bundle. Push and `gh` stay on the host.
- `docker run -d --cap-drop ALL --security-opt no-new-privileges --memory 4g --pids-limit 512`, kept after exit (no `--rm`), read with `docker logs`, then removed with `docker rm -f`.
- Auth is passed as `-e CLAUDE_CODE_OAUTH_TOKEN` with no value in the argv, and Claude runs with `--dangerously-skip-permissions`.

Your answers:
- Runs go in containers with the daemon kept on the host.
- **tmux is replaced entirely.** Docker keeps a detached run alive across daemon restarts, and `docker logs -f` is the attach, so neither tmux nor ssh is needed.
- The OAuth token is kept in the keychain.
- His work-volume model, with skip-permissions.
- Cleanup happens when the PR merges or closes, or when the work is cancelled.

## Shape

Every work gets a **work volume** `factory-wo-<project>-<n>`, holding `/work/repo` (the clone) and `/work/claude` (`CLAUDE_CONFIG_DIR`, so a conversation resumes across a work's runs and learn can fork it). Two kinds of container use it:

1. **The workspace** (`factory-ws-<project>-<n>`) is long-lived and idle (`sleep infinity`), on the default network, as `engineer`, with `factory-cache` mounted. The daemon's deterministic steps run in it through `docker exec`: git (rev-parse, commit, soft reset, diff, merge, rebase, bundle), the worktree setup, Generate commands and the test gate. Each `exec` costs tens of ms; a `docker run --rm` per git call would be too slow.
2. **Runs** (`factory-run-<runId>`): one per Claude run, made with `docker create` using his flags plus the work volume and `factory-cache`, and `-e CLAUDE_CODE_OAUTH_TOKEN` (value only in the docker CLI's spawn env). Then `docker cp` puts `prompt.md`, `system.md` and `settings.json` in, and `docker start` runs it. Its command is a small `run.sh`: `claude -p … --dangerously-skip-permissions < prompt.md`. The daemon follows `docker logs -f` into the run dir's `events.jsonl` (rewritten in full after a daemon restart), and reads the exit code from `docker inspect`. `readResult`, the Log tab and `format.ts` keep reading `events.jsonl` unchanged.

**Refs in and out, all through bundles on the host:**
- **Seed:** the host fetches `origin <base>` (and the work's branch if it exists), then `git bundle create`. `init` in the workspace clones it, sets `origin/*` refs and checks out `factory/wo-<n>-<slug>`.
- **Import** (stacking, rebase onto another work, deps): the host fetches the branches into a bundle, and the workspace fetches it into `refs/remotes/origin/*`.
- **Export** (Delivery): the workspace runs `git bundle create - <branch>`, the host fetches it into the repo's local branch, and `pushBranch(project.repoPath, branch)` runs on the host as today.
- **Copied files** (`worktree.copy`, e.g. `.env`): `docker cp` from the main checkout into `/work/repo`. They're still left out of commits (`commitAll`'s `copied`).
- **PR images:** the Testing report's `![…](/work/repo/…)` files are copied out to `~/.factory/works/<id>/images/` before `resolveImages`.

## Steps

### 0. Before starting
Commit the current backlog (126 files) in atomic commits, queued as your rules say, so this change can be reviewed on its own.

### 1. Spike (results go in `docs/BASIC.md` (g), before any code depends on them)
These are queued commands, because the sandbox hides Colima's socket and `~/.docker`. Build a draft image, then check:
- (a) `claude -p` works with `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`.
- (b) `--dangerously-skip-permissions` isn't refused by the org's managed settings (`disableBypassPermissionsMode`), and what Claude Code's sandbox does under `--cap-drop ALL` (no bubblewrap). If it's forced on and fails, turn it off in the run's `--settings`, since the container replaces it.
- (c) `engineer` can write to a fresh named volume. He needed a one-time `chown` as root.
- (d) The warm vs cold `npm ci` on Colima.

### 2. `@factory/container` (new package; plain `docker` CLI through `Bun.spawn`, no SDK)
- `image.ts`: `Dockerfile` at `packages/container/Dockerfile`. His base and tools, plus `just`, Claude Code pinned to the version seen in preflight, `DISABLE_AUTOUPDATER=1`, and `USER engineer`. Build the image as `factory-run:<hash of the Dockerfile>` so a change rebuilds it.
- `volumes.ts`: `ensureCache()` (create plus the chown), and creating and removing work volumes.
- `workspace.ts`: `Workspace` with `exec(argv, {env})`, `sh(cmd)`, `readFile`, `exists`, `cpIn`, `cpOut`, `seed(bundle)`, `importRefs(bundle)`, `exportBranch()`. Plus `ensure()`, which restarts a stopped workspace, and `remove()`. A `LocalWorkspace` (a host folder) implements the same interface for the tests.
- `run.ts`: `DockerLauncher` implements `Launcher` (`packages/agent/src/launcher.ts`): `start` / `state` / `kill` / `sessions` map to create+cp+start / inspect / `rm -f` / `ps -a --filter name=factory-run-`.

### 3. Daemon on the workspace
- `packages/daemon/src/stages.ts`: the `worktree` job becomes "make the work volume, seed it, copy files, run setup". Every `git(cwd, …)`, `shell(…, cwd)`, `commitAll`, `undoCommitsSince`, `committedSince`, `diffStat` and `headSha` call goes through the work's `Workspace`. The helpers in `packages/git/src/commit.ts` take a runner (`(argv) => Promise<Run>`) in place of a cwd, so the host and the workspace share them.
- `packages/daemon/src/stack.ts` and the rebase path (`stages.ts` around lines 578–595) import refs first. `deps.ts` stays on the host repo, as it is.
- `learn.ts` `failedRun`: `sessionFile` checks `/work/claude/...` through the workspace. Learn and prune runs that aren't tied to a work get a scratch volume.
- `daemon.ts` `defaultLauncher`: the `DockerLauncher`, with the image ensured at start. The token is read once from the keychain (`factory` / `claude-oauth`), the same way `packages/clickup/src/auth.ts` reads it, and kept in memory.
- Remove the `works.worktree_path` and `runs.tmux_session` columns' meaning: a migration renames `tmux_session` to `container`, and `worktree_path` holds the volume name.

### 4. Remove tmux
Delete `packages/agent/src/tmux.ts`, `agent/tmux.conf` and `TmuxLauncher`. In the TUI (`packages/tui/src/screen.ts`), `a` suspends the screen and runs `docker logs -f --tail all <container> | bun format.ts` (`q` / `ctrl-c` returns). In preflight (`checks.ts`, `preflight.sh`), replace tmux with docker plus colima running, build the image, create the cache, and ask for `claude setup-token` and store it in the keychain. `settings.agent.path` and `allowBash` no longer apply to runs; the settings popup says so. Refused-command tracking is left in place and stays empty.

### 5. Cleanup on merge, close or cancel
- Migration: `works.cleaned_at`.
- Timer `pr-check` every 10 min (TRIGGERS.md table): for delivered works not cleaned, `prState` (`packages/gh/src/pr.ts:57`) gives MERGED or CLOSED, which becomes an event `work.pr_closed`. The dispatcher (`dispatcher.ts`) queues a `cleanup` shell job for it, and for `work.cancelled`, but only once the work's learn job has finished.
- The `cleanup` handler runs the teardown in the workspace, then `docker rm -f` on the workspace and any runs, `docker volume rm`, deletes the host's local branch (`git branch -D`, the remote is left alone), and sets `cleaned_at`. Works from before this change that have a host worktree get `removeWorktree(root, path, {teardown, branch, deleteBranch: true})` (`packages/git/src/worktree.ts`).
- Onboarding's "Try it" (`tryWorktree`, `daemon/src/setup.ts`) times a throwaway volume, seed and setup in place of a host worktree.
- `sf cmd work show` and the TUI's Overview show "cleaned up" with the time.

### 6. Docs
- `FEATURES.md`: drop the two "Not in this build yet" lines. Add "Containers" (image, cache, volumes, attach) and add cleanup to the flow.
- `WORK_ORDERS.md` (the worktree becomes a work volume), `TRIGGERS.md` (`pr-check`), `BASIC.md` (spike g), `CLAUDE.md` layout (`container` package).
- The plan's M8 line in `~/.claude/plans/i-want-you-to-linked-castle.md`, updated with how it was built.

## Known limits (said in the docs)
- Atlas's tests that need the host's Docker can't run in the gate, because there is no socket. Its test command has to leave those out, or the gate is `skip` with the cards' checks as the test.
- Runs have open egress on Docker's default network, as his do. An egress allowlist comes later.
- `docker inspect` on a run shows the token's value to anyone who can reach the Colima socket. That's the same trust as the keychain user. It's never in the db, the logs or argv.

## Verification
- `bun test`: `LocalWorkspace` runs the existing go/stack/delivery tests unchanged in shape. New tests cover the dispatcher (`work.pr_closed` and cancel queue a cleanup only after learn), the cleanup handler against a fake workspace, the `DockerLauncher` argv and state mapping with a stand-in `docker`, and the bundle seed/import/export against temporary repos.
- `just typecheck`, then `sf cmd daemon reload`.
- Real run, queued (you approve starting a work since it costs money): a throwaway GitHub repo with a tiny npm test suite. Press `g` and watch with `a`. Check `docker ps -a`, `docker volume ls` and the PR. A second work should show the warm-cache setup time on the Overview. Then merge the PR and check that within 10 min `factory-ws-*`, `factory-wo-*` and the local branch are gone.
- Restart the daemon mid-run. The run should be picked up from `docker inspect` and `docker logs`.
