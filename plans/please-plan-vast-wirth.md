# `sf cmd`: control and change the running factory from the command line

## Context

Today only the TUI can control factory. When WO-1 got stuck, this session could read its logs but not act: every next step ("restart the daemon, add this rule, press `r`") went back to you.

`sf cmd <thing> <action> …` fixes that. You, or a Claude session you're talking to (like this one), can inspect, control and change factory while it runs. "Run all the work" becomes one command: `sf cmd work run all`.

**What you decided**

| Question | Answer |
|---|---|
| Who uses it | You, or Claude in a session like this one |
| Approval | None: every change applies at once |
| Reach | Data, settings and factory's own source code |
| npm lockfile for WO-1 | Out of scope; discussed later |

**My calls (say if you want any changed)**

- **Runs on cards don't get it.** Your example was this session, so a run such as WO-1's Development can't use `sf cmd` or read the daemon's secret. Card text is written by others, and with no approvals it could otherwise change factory.
- **Source code** is edited with Claude's normal tools. The command's part is loading it safely: `sf cmd daemon reload`.
- **`run all`** starts every pending work and retries every waiting one. Works still go through the one agent slot in turn. `--dry-run` only lists them.
- **No prompts.** Commands never ask, since Claude can't answer. A snapshot restore, which rewrites ClickUp cards, prints its plan unless given `--yes`.

## Commands

`<alias> cmd` alone lists them all. Each takes `--json`. The project is the only one, the one whose repo you're in, or `-p <name>`.

| Thing | Actions |
|---|---|
| `work` | `list` · `show` · `plan` · `log` · `run <WO-n…\|all>` · `go` · `retry` · `replan [--note "…"]` · `cancel` · `wait` |
| `job` | `list` · `show` · `log` · `refused` · `retry` |
| `card` | `list` · `show` · `sync` · `regroup` |
| `settings` | `get [key]` · `set <key> <value>` · `add`/`remove <key> <item>` (lists) · `history` |
| `knowledge` | `list` · `show` · `add` · `edit` · `archive` · `bring-back` · `pin` · `approve` · `reject` · `history` · `restore` · `prune` |
| `snapshot` | `list` · `tag` · `delete` · `restore` |
| `project` | `list` · `show` |
| `daemon` | `status` · `reload` · `events` |
| `api` | `<METHOD> <path> [json]`: any route the list above doesn't cover |

- `work show` says everything needed to act: stage, reason, last error, refused commands.
- `work wait` returns when a work is delivered, stuck or cancelled, or on `--timeout`.
- Long text (`--body`, `--note`) also comes from a file or stdin with `-`.
- Exit codes: 0 done, 1 failed, 2 wrong usage, 3 daemon unreachable.

## Steps

### 1. The command layer

- `packages/tui/src/cmd/` (new), called from a `cmd` case in `packages/tui/src/main.ts`. One table of commands (name, arguments, help, function) drives parsing, the help and `--json`. No new dependency.
- It uses `daemonClient` (`core/src/client.ts`), so it goes through the same routes, checks and events as the TUI. "Only the dispatcher creates jobs" still holds.
- `settings set` checks that the key exists first: the API silently drops an unknown key inside a section.

### 2. Re-plan

A retry only reruns the failed stage with the old plan; nothing can plan again today.

- `POST /works/:id/replan {note?}` (`daemon/src/work-routes.ts`) for a **waiting** work, logged as `work.replan_requested`.
- `dispatcher.ts`: cancels the work's unfinished stage jobs, sets its stages to pending, makes it active and queues Planning.
- Stage jobs are unique by `planning:<work>:r1`, so a second round would be dropped as a duplicate. The round goes in the job's payload and its key, and each stage passes it to the next.
- Planning's prompt gets the previous plan, why the work got stuck, and your note. The branch and worktree stay.
- The TUI gets it too: a "Plan again" action and search command on a waiting work.

### 3. Settings history

With no approvals, every settings change should be traceable. Today only four keys are.

- `PATCH /projects/:id/settings` (`server.ts`) adds `changes: [{key, before, after}]` to its `settings.changed` event. Settings hold no secrets.
- `settings history` reads those. Knowledge changes already have a history; the API also takes a `reason`, so `--why` is kept there.

### 4. `daemon reload`

Loads edited source while works run:

1. Typecheck and `bun test`. If either fails, the old daemon keeps running.
2. Wait up to 2 minutes for jobs running inside the daemon (worktree, delivery) to finish. Claude's runs are in tmux, and `runner.recover()` already picks them up again.
3. Copy the db to `~/.factory/backups/` (the last 5 are kept), since new code may migrate it.
4. Restart with `stop`/`start` (`tui/src/service.ts`) and check it answers with the new code version. If not, print the log's end and the backup's path.

`--skip-tests` skips only the tests.

### 5. Working from a sandboxed session

This session's sandbox refuses connections to `127.0.0.1:7461`, and `sf status` wrongly calls that "not running".

- `status` and `cmd` say "can't reach the daemon; it may be blocked by a sandbox" when its pid file is there, and exit 3. `start` must not start a second daemon in that case.
- **From here I'd run `sf cmd` through your existing `checks.local.d` queue,** as your global instructions say for blocked commands. Nothing to set up, but each call takes a few seconds.
- **Optional, yours to decide:** letting `sf cmd` run outside the sandbox in your Claude Code settings would make it direct. I won't change that, and I'd check the exact setting against the docs first.

### 6. Keeping it from card runs

`agentSettings` in `stages.ts` denies `Bash(<alias> *)` and reading `daemon.token`, whatever the project's own rules allow. The same goes for learn, which can read files.

### 7. Docs

- `CLAUDE.md`: a short "Controlling the running factory" section, so any session in this repo knows to use `sf cmd` instead of handing you steps.
- `FEATURES.md` (commands), `WORK_ORDERS.md` and `TRIGGERS.md` (re-plan).

## Commits

The three uncommitted prompt files (question a requirement, look in the repo first) go in first as their own commit. Then one per step, tests separate.

## Not in this plan

- Running npm or generating lockfiles. WO-1's card needs npm to run, so **re-planning alone won't get it through**.
- Factory delivering changes to its own repo as works and PRs. You can already add the repo as a project.

## Verification

- **`bun test`**, new cases:
  - parsing, help, `--json`, exit codes, picking the project
  - `run all` starts the pending, retries the waiting, and leaves the rest
  - an unknown settings key is refused; list add and remove; the history shows before and after
  - re-plan end to end in the style of `go.test.ts`: stuck in Development, re-planned with a note, then through to delivered, and a second re-plan works
  - `reload` keeps the old daemon when the typecheck fails, and a run in progress survives a restart
  - a card run's settings deny the command and the secret, even with a broad rule allowed
- **`just typecheck`.**
- **For real, from this session through the queue:** `sf cmd daemon reload`, `work list`, `work show WO-1`, a setting changed and changed back. I won't start or retry real works as a test, since they cost money and can open PRs.
