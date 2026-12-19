# Phases tab in a work's detail

## Context

A work's detail has Overview, Log and Plan. Log only shows the newest run, so you can't see what happened before it: a Development that failed, the learn run that followed, the re-planning. The new **Phases** tab goes right after Overview and replaces Log. A sidebar lists the work's phases in the order they happened. Next to it is the selected phase's log, which follows the run live while it's going.

Decided with the user:
- Phases **replaces** Log. The tabs become Overview, Phases, Plan.
- Phases are the **stages and learn**: Planning, Development, Testing, Delivery and Learn. The setup jobs (moving cards, worktree, base) are left out.
- There is **one row per attempt**. For example: Development ✗, Learn ✓, Planning ✓, Development ✓.

## The phases (new pure module `packages/tui/src/phases.ts`)

`phasesOf(work: Work, jobs: JobView[]): Phase[]`:
- Each run of a job of type `planning | development | testing | delivery | learn` becomes one phase, sorted by `startedAt`. A phase has `{ runId, jobId, type, attempt, state: "running" | "done" | "failed", startedAt, finishedAt }`. A `succeeded` outcome is `done`. `failed`, `lost` and `cancelled` are `failed`.
- After those come the **future** phases (`state: "future"`, no run):
  - jobs of those types that are queued or waiting with no run yet (e.g. a learn job, or a retry not yet started);
  - then the stages in `STAGES` (`packages/core/src/works.ts`) after the newest stage phase, unless they're already queued.
  - A work that's `delivered` or `cancelled` has no future phases. A `pending` work shows all four stages as future.
- Labels come from `jobName(type)` in `packages/tui/src/jobs.ts`. A row whose job has more than one run gets `· 2` added to its label.

Marks use `markSeg` from `packages/tui-kit/src/text.ts`:
- `running` is today's spinner, `markSeg("running", ticker.n)`.
- `done` is the green `✓`.
- `failed` is the red `✗`.
- `future` is a dim `○`, with its label dimmed too.

## The tab (`packages/tui/src/screen.ts`)

- `WORK_TABS_DETAIL = ["Overview", "Phases", "Plan"]`. Tab index 1 keeps its place, so the 2 s `logTimer` and `loadWork` keep refreshing it.
- **Layout.** In the detail panel, a row box holds a fixed-width sidebar (`TextRenderable`, about 20 columns, a dim rule on its right) and then `details`. The sidebar is visible only on a work's Phases tab. `detailWidth()` already reads `details.width`, so the log wraps in the room left over.
- **Selection.** Add `phaseAt` (a run id) and `phaseFollow` (true until you move).
  - The sidebar isn't a focus target. Its rows can't be focused one by one.
  - With the detail focused on the Phases tab, `j/k` in `moveBy` moves `phaseAt` over the phases that have a run. Future rows are skipped, since they have nothing to show. `J/K` still scroll the log (`scrollDetail`).
  - The selected row gets the quiet cursor background, like a reference row.
  - By default the newest started phase is selected. While `phaseFollow` holds, a new phase starting moves the selection to it. Moving with j/k stops that. Selecting another work selects the newest phase again.
- **Right side.**
  - The header shows the phase name, `attempt n`, then the time and cost (reuse `timeCell`).
  - Below it is the selected run's `/runs/:id/log?lines=400&ansi=1`, drawn with the existing `logRows` (Markdown for Claude's text) with `{ tail: true }`.
  - Delivery has no Claude output, so it shows its result or error instead (`jobResult` and `lastError`, as `renderJob` does).
  - With no phases yet, the existing dim "No output yet…" line.
- **Loading.** `loadWork` fetches the log of the run in `phaseAt` instead of `lastRun()`. `lastRun()` is still used for the default selection. A running phase gets its log every 2 s through `logTimer`, as today. A finished run's log doesn't change, so it's fetched once when selected.
- **Spinner.** While the Phases tab is shown and a phase is running, subscribe to `ticker` (`packages/tui-kit/src/list.ts`) and redraw only the sidebar text.
- Rename the old Log references (`logLines` becomes the phase's log, hint texts, the work header's `lastRun()` subtitle).

## Docs

`docs/tui-theme.md`: the work-detail line (about l.391) and its section get a Phases description in place of Log: the sidebar, the marks, j/k, follow. Also update the "Where things stand" row.

## Commits (gitmoji, title only)

1. `:sparkles: Add a Phases tab to a work's detail: its phases in order, each with its log`
2. `:white_check_mark: Add tests for a work's phases`, in `packages/tui/src/phases.test.ts`: order across fail → learn → replan, one row per attempt, future stages and queued jobs, delivered and cancelled works have no future phases, marks.
3. `:memo: Describe the Phases tab`

## Verification

- `bun test packages/tui` and `bun run typecheck`.
- Open the TUI on a work that has runs and go to the Phases tab:
  - the order and marks match `sf cmd work show WO-n` (or `/works/:id`);
  - j/k switch logs;
  - a running stage's log keeps updating and its spinner turns;
  - future stages are dim and get skipped by j/k.
- Capture a frame with the OpenTUI test renderer if a live work isn't running.
