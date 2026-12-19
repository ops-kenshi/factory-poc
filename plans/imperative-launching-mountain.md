# Works that depend on other works (blockers)

## Context

Some works build on another work's changes, and that work's PR is often still in review, not on `dev` yet. Today
every work branches from the base branch (`worktree` job in `packages/daemon/src/stages.ts`), so such a work misses
the changes it needs and fails or redoes them. The user wants:

- **Grouping** to record which works depend on which, including works already in review.
- **Planning** to confirm or add dependencies, and to decide what the work needs first.
- **The branch** to be based on the right place, so it has every change its cards need to work:
  - no dependency left unmerged: the base branch as now;
  - one unmerged dependency branch: that branch, and the PR targets it (stacked);
  - several: only when one of them already holds all the others (they're stacked), base on that one.
  - Otherwise the work is **blocked** until the dependencies are "baseable": all merged, or all but one merged (and
    that one rebased on `dev`), or stacked together.
- **A dependency not delivered yet** (no pushed branch): the work waits, and starts by itself once it is delivered.
- **ClickUp**: a comment on the cards when Planning decides this, plus a line in the PR comment Delivery posts.
- **The TUI** shows them as **Blockers**, a section of their own beside References, for works, jobs and cards.

## Data

- New migration in `packages/db/src/migrations.ts`: `work_deps(work_id, depends_on, reason, source 'grouping'|'planning', created_at, PRIMARY KEY(work_id, depends_on))`, both columns referencing `works(id) ON DELETE CASCADE`.
- `packages/db/src/works.ts`: `deps(workId)`, `dependents(workId)`, `setDeps(workId, source, list)` (replaces that source's rows).
- `packages/core/src/works.ts`: a `Blocker` type: `{ work: {id, number, title, status, branch, prUrl}, reason, source, state }`, where `state` is `waiting` (not delivered), `in review` or `merged`. The work API (`GET /works/:id` and the lists in `packages/daemon/src/work-routes.ts`) adds `blockers`.

## Grouping (`work-creation`)

- Schema (`workCreationSchema` in `packages/core/src/works.ts`): each work gets `depends_on: [{ work, reason }]`, where `work` is another key in this output or `WO-<n>` of an existing work.
- `validateWorkCreation`: rejects unknown keys or numbers, a work depending on itself, and cycles.
- Prompt (`packages/daemon/src/work-creation.ts`, `prompts/work-creation.md`):
  - "Open works" also lists **delivered works whose PR is open**, with branch and PR;
  - rule: list a dependency only when this work's cards need the other's changes to work, not just a shared area.
- The dispatcher's `work_creation.proposed` handling writes the deps with source `grouping`.

## The base decision (one function, used twice)

`packages/daemon/src/deps.ts` (new): `resolveBase(ctx, work)` returns one of:

- `{ base: <base branch> }`;
- `{ base: <dep branch>, stackedOn: WO-m }`;
- `{ blocked: why }` or `{ waiting: why }`.

How it decides:
- Fetch `origin` for the base and the dep branches.
- A dep is merged when `git merge-base --is-ancestor origin/<dep> origin/<base>`.
- A dep with no pushed branch, or whose work isn't delivered, means waiting.
- Of the unmerged branches, pick one that contains all the others (`--is-ancestor` each). With none, blocked: "WO-3 and WO-5 are on separate branches: merge one, or stack them".
- Git calls reuse `git()` and `baseRef()` from `@factory/git`.

## Flow

1. **Before the worktree.** The dispatcher doesn't start (go / auto-run) a pending work whose grouping deps include one not delivered. It marks it waiting with `waiting_reason` "Waits for WO-m: <reason>". Starting the queue skips it and goes on to the next work.
2. **The `worktree` job** calls `resolveBase`:
   - waiting or blocked: the work waits with that reason;
   - otherwise it branches from the chosen base and records a `base_branch` artifact (plus `base_sha` as now).
3. **Planning.**
   - The prompt gets a `## Blockers` section (each dep, its branch, PR, state and reason) and `## Works in review` (other delivered, unmerged works).
   - The preset (`prompts/planning.md`) asks for a `## Depends on` section: `- WO-<n>: why`, or "None". It also asks for the prep the work needs from those branches.
   - `planning.finish` parses it (like `plannedTestCommand` / `plannedGenerate`): an unknown WO number fails the plan, and the deps are stored with source `planning`.
4. **After the plan, a rebase step** (a new shell job `base`, queued by the dispatcher between planning and development):
   - It runs `resolveBase` again.
   - If the base changed and the branch has no commits past `base_sha`, it moves it with `git switch -C <branch> <newbase>` in the worktree, then updates `base_branch` and `base_sha`.
   - With commits already there (a replan), it rebases onto the new base. A conflict makes the work wait.
   - Waiting or blocked: the work waits.
   - It comments on the cards (below).
5. **Unblocking.**
   - When a work is delivered, its dependents waiting on it are re-checked.
   - On each project sync, works blocked on unmerged or separate branches are re-checked with a `deps.check` shell job, since factory doesn't see merges otherwise.
   - A work that becomes baseable moves on: a pending one goes to the worktree, a waiting one to `base`.
6. **Delivery.**
   - `createPr --base` is the `base_branch` artifact, so a stacked PR targets the dependency branch.
   - The PR body (`prText`) starts with one context line: "Stacked on #<n> (WO-m); retarget to `dev` once it merges."
   - The card comment adds: "Built on WO-m (<PR url>): merge that one first."

## ClickUp comments (Planning)

Comments are posted through `tracked(...).addComment`, like `needsInfoComment` in stages.ts, as rich text marked `[factory]`. Each is skipped when the same text is already on the card. Three cases:
- built on: "WO-n is built on WO-m's branch `<branch>` (<PR url>), still in review."
- waiting: "WO-n waits for WO-m (<reason>) to be delivered before it starts."
- blocked: "WO-n needs WO-a and WO-b, which are on separate branches: merge one or stack them."

## TUI and cmd

- `packages/tui/src/screen.ts`: a **Blockers** section above References, using the same `referenceLines` rows and `RefItem`:
  - **Work:** its blockers.
  - **Job:** its work's blockers.
  - **Card:** its work's blockers.
  - Each row is `work` + "WO-m title", with the state as its label and a mark (waiting / in review / merged). Enter goes to the work.
  - A work list row whose work is blocked gets the waiting mark.
  - Follow `docs/tui-theme.md` and update its table.
  - `screen.ts` has other sessions' uncommitted edits (the `RGBA` tsc error at line 87): change only the References code there.
- `packages/tui/src/cmd/work.ts`: `work show` prints a Blockers block. `--json` includes them.

## Docs

`docs/FEATURES.md` (the flow, blockers, stacked PRs) and `docs/WORK_ORDERS.md` (the work_deps term and `base` job).

## Verification

- **core** (`packages/core/src/works.test.ts`): dependencies in grouping's output: a key, a WO number, an unknown one, a work depending on itself, a cycle.
- **daemon `deps.test.ts`** (new): `resolveBase` on a throwaway repo with a bare origin:
  - none, one merged, one in review: stacked;
  - two on separate branches: blocked;
  - two stacked: the top one;
  - one not delivered: waiting.
- **daemon `go.test.ts`**:
  - a work depending on a pending work waits, then starts once that one is delivered;
  - its worktree branches from the dep's branch;
  - the PR is created with `--base <dep branch>` and the "Stacked on" line;
  - the card comments are posted once;
  - a plan's `## Depends on` moves the branch in the `base` job.
- **tui** (`references.test.ts`): Blockers rows for a work, a job and a card.
- Then run `bun test packages`, tsc per package, and `sf cmd daemon reload` (queued). Check with `sf cmd work show WO-n` on meridian's works after a regroup, which costs a grouping run, so only if the user asks.
