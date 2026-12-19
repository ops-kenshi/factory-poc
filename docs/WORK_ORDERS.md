# Work Orders

What a **work order** ("work" for short) is, what it contains, and how it moves. The diagram is the "Work Order" section of `architecture.excalidraw`. The broader system is described in `OVERVIEW.md`.

## Terms

| Term | Meaning |
|---|---|
| **Card** | A ClickUp card. External; it serves as context. |
| **Work** | The unit of intent. It links 1+ cards, moves through stages and has a timeline. Example: `WO-42`. |
| **Revision** | One version of a work's context. Adding a card creates a new revision. |
| **Stage** | One step of a work: planning, development, … |
| **Pipeline** | A project's list of stages, marking which are required and which are optional. |
| **Job** | One item in the queue that a daemon claims. A stage creates 1+ jobs. |
| **Run** | One attempt at a job. Each retry is a new run. |
| **Lease** | A daemon's claim on a job, kept alive by heartbeats. |
| **Artifact** | Something a work produces that persists: branch, plan, PR, reports. |
| **Blocker** | Another work a work builds on: its cards need that work's changes to work. Grouping or Planning names it. |
| **Event** | One entry in the server's append-only log. A work's events form its **timeline**. |
| **Daemon** | The background process on each machine. It talks to the server and does the AI work. |
| **Frontend** | The TUI, and later a GUI. It attaches to the daemon and can detach without stopping anything. |

## Life of a work

```
cards change ──▶ Work Creation job ──▶ proposal ──▶ WO-42 rev 1 ──▶ stages ──▶ delivered (PR open) ──▶ done (merged)
                                                        ▲
                       card attached ───────────────────┘  rev 2: rewind to first stage, run as a delta
```

1. **Intake.** ClickUp webhooks and the reconciliation poll put card changes on the server.
2. **Work Creation job.** This is a job of its own and does not belong to any work. It queries ClickUp to decide how cards group into works:
   - **Inputs:** cards not yet in a work, the project's open works, and ClickUp queries such as same list or sprint, parent and subtasks, linked tasks, tags and assignee.
   - **Outputs:** proposals. Each proposal is one of:
     - `create work {cards}`
     - `attach card → WO-n`
     - `ignore (reason)`
     - `needs-human`
   - **Applying proposals:** proposals either land in the inbox for approval or are applied automatically, depending on a project setting. The default is the inbox.
3. **Stages run.** The work follows its project's pipeline. Each stage creates jobs, and daemons lease and run them.
   - **Recovering:** a stage that fails gets past it on its own where it can. See "Recovering" below.
   - **Stuck:** a work that waits can be **retried** (the failed stage again) or **planned again**: its stages go back to pending and run as a new round of jobs in the same worktree, and Planning is told what went wrong. It stays the same revision, as its cards didn't change.
   - **Blockers:** a work whose cards need another work's changes doesn't start from the base branch without them. See "Blockers" below.
4. **Delivered.** All stages have passed and the PR is open. The work waits for a human to merge.
5. **Done.** The Git Watcher sees the merge and closes the work.

## Anatomy of a work

| Part | Contents |
|---|---|
| **Identity** | id (`WO-42`), project, environment (base branch), title, severity, status, which Work Creation run created it |
| **Context** | linked cards, each marked with the revision it was added in; a **snapshot** of the card content taken at each revision, so jobs read stable input; a reference to the repo's rules (`CLAUDE.md`, skills) |
| **Revisions** | number, trigger (`created` or `card added`), context diff from the previous revision, which stage it rewound to |
| **Stages** | per revision, instantiated from the pipeline: name, required or optional, state, jobs |
| **Jobs → Runs** | each stage's jobs, and each job's attempts (daemon, outcome, tokens, duration, transcript) |
| **Artifacts** | branch, plan, PR, test reports, review notes, summaries. **Versioned per revision and never reset.** |
| **Timeline** | every event for this work, plus run transcripts (pruned after the retention window) |

## Revisions: adding a card

When a card is attached to an existing work, by the Work Creation job or by a human, three steps run that only happen on a new revision:

```
Card added ──▶ Supersede ──▶ Context Diff ──▶ rewind to Planning (the normal pipeline, run as a delta)
```

In detail:

- **New revision.** `rev n+1` starts with a fresh context snapshot and a diff against `rev n` (for example, "Card C added").
- **Stages rewind.** The stage pointer goes back to the first stage. The stages of `rev n` stay in the history, so you can still see what happened.
- **Work does not reset.**
  - The branch, commits, PR and artifacts all carry over.
  - Every stage in the new revision runs as a **delta**: its input is the previous revision's artifacts plus the context diff. Planning amends the existing plan, and Development changes the existing branch.
  - Testing still runs the **full** suite, because new code can break old code.
- **In-flight job.** The daemon learns at its next heartbeat that the job has been superseded. It commits its work in progress to the branch and stops. The run's outcome is `superseded`, and the new revision's first stage is queued.

## Stages (starter set, to refine later)

| # | Stage | Kind | What it does |
|---|---|---|---|
| 1 | Planning | required | Reads the cards and the repo, writes or amends the plan, and asks on the card if something is ambiguous (the work then waits). |
| 2 | Development | required | Implements the plan on the work's branch. |
| 3 | Testing | required | Runs unit tests and lint, plus agent-written tests. E2E runs depending on severity. |
| 4 | Assessment | required | Sets severity. Floor rules apply: it may raise severity, never lower it. It can add a **Human Review** stage. |
| 5 | Review | optional | Agentic review: specialist reviewers, including a check on the quality of the tests. |
| — | Human Review | conditional | Added only when Assessment requires it. |
| 6 | Delivery | required | Opens or updates the PR into the configured base branch, and watches CI. |

A project's pipeline as configured (sketch):

```yaml
pipeline:
  - planning                      # required, cannot be disabled
  - development                   # required
  - testing:    { e2e: by_severity }
  - assessment                    # required
  - review:     { enabled: false }  # optional
  - delivery                      # required
```

## Recovering

Factory stops for a person only when it can't get past a failure itself. When a stage that runs Claude (Planning, Development, Testing) fails:

1. **Learn first.** With a try left, a `learn` job reads the failure before the retry, and the retry waits for it (no timer). What it changes is in place for the retry: an entry, or a setting such as the test command or the worktree setup.
2. **Setup runs again.** A changed worktree setup runs in the existing worktree before Development or Testing, so a step it adds (a virtualenv, say) is there for the retry. Each worktree records the setup it last ran.
3. **Approvals hold it.** A setting or script learn proposes waits for your approval. The work waits too, its reason starting `Approval: `, and carries on by itself once you approve or turn the proposals down. `g` doesn't wait for the decision.
4. **Planned again once.** Out of tries, the work is learned from again, then planned again with why it failed, as `P` does, once per work and while its cards' budget lasts.
5. **A refused command isn't retried.** A run refused a command it needed would be refused again, so it skips the retry: it's learned from, then planned again, told which commands to do without (a check only a person can run goes in the PR for them).
6. **Then it's yours.** After that one new plan, the work waits, also when the new plan was refused a command too (only you can allow one).

What waits for you is listed by `GET /needs-you`, shown in amber above every TUI screen, and reached with `!` (`sf cmd work needs` from the command line).

## Sessions

Which Claude Code conversation a run starts in. A run that continues one resumes it (`claude --resume`), so it keeps what was read and decided there; the rest start a new one.

| Run | Conversation |
|---|---|
| Planning | New. It starts the round: a replan or a new revision queues a new Planning, and a round never continues the one before it |
| Development | Continues Planning's, then its own last attempt, so a retry knows what it tried |
| Testing | New, then its own last attempt: it checks the change without taking Development's word for it |
| Learn after a failure, or when stuck | A copy of the failed run's (`--fork-session`), so it sees everything that run did; the failed conversation is left as it was. A retry of the learn run starts a new one |
| Learn after delivery, grouping, prune | New |

- **Only from a run that ended with a result,** and only while Claude Code still has that conversation for the worktree (`~/.claude/projects/<folder>/<id>.jsonl`). Otherwise the run before it, or a new conversation.
- **The stage's own instructions come first in its prompt.** Claude Code keeps the system prompt a conversation began with, so a continued run's prompt starts with its stage's preset and knowledge and says they replace the earlier ones. Tools, permissions, model and effort are the run's own.
- **The run's session id** is saved when it starts, or for a copy, from its result.
- **A run's cost is its own.** Claude Code reports a continued conversation's total, earlier runs included; factory takes off what the run it continued reported, so budgets and costs count each run once.

## Blockers

Grouping lists, per work, the works its cards need (`depends_on`: another new work, or an open or delivered `WO-n`). Planning confirms them or adds more in the plan's `## Depends on`. They're kept per work in `work_deps`, with who said so and when the other work was seen merged.

Where the branch starts is decided before the worktree is made, and again after Planning (the `base` job, before Development):

- **A blocker isn't delivered:** the work waits ("Blocked: WO-2 waits for WO-1 …"). Go doesn't start it; it starts by itself when that work is delivered.
- **All merged** (the branch is on the base branch, or the PR is merged, a squash merge included): the base branch.
- **One in review:** that work's branch, and the PR stacks on it ("Stacked on #7 (WO-1); retarget to `dev` once it merges.").
- **Several in review:** the one whose branch holds all the others, when they're stacked. Otherwise it waits, blocked, until all but one are merged or they're stacked. Each sync looks again, since factory doesn't hear of merges.
- **Stacked by factory:** retrying a blocked work with a note (`n`, `work retry --note`) lets it go on. It starts from the branch that holds the most of the others (the newest on a tie). Its Development run gets `factory-stack` in its folder, the one factory command a run may call: allowed by an exact rule, it asks the daemon with a key made for that run, and only while the run is going. Factory merges the blockers the branch doesn't hold yet (each a merge commit, kept out of Development's own commit) or, on a conflict, leaves the branch as it was and names the files. The PR stacks on the base branch's PR and says to merge the others first.

A branch that already has commits (planned again) is rebased; one that doesn't rebase cleanly makes the work wait. The cards get a comment saying what the work is built on or waits for, and the PR's comment says which PR to merge first. The TUI shows blockers in their own section above a work's, job's or card's References.

## Cleaning up

A work's worktree and its local branch go once nothing needs them:

- **Its PR merged or closed.** Every 10 minutes, while a project has delivered works whose PRs are open, a `pr-check` job asks gh about each. A merged or closed one is noted on the work (`work.pr_closed`).
- **It was cancelled.**
- **And no learn run of it is left**, since learn reads the worktree's Claude conversation. A learn job still queued or running holds the cleanup until it ends.

Then the `cleanup` job runs the worktree's teardown command, removes the worktree, deletes the local branch and marks the work cleaned up (`work.cleaned_up`). The branch on origin stays: the PR points at it, and so do works stacked on it. Each step is safe to run again. `work show` and the work's Overview say when the PR merged or closed and when it was cleaned up.

## Job types (proposed)

Every job runs on a daemon; the server runs no AI. Context Diff and Supersede are not jobs: the server works out the diff, and the daemon handles supersede.

| Group | Job type | Triggered by | Belongs to | What it does |
|---|---|---|---|---|
| Intake | `work-creation` | card / Slack webhook (debounced) | no work (it creates them) | Queries ClickUp and proposes how cards group into works |
| Stage | `planning` | work created · new revision · card reply | a work | Writes or amends the plan; asks on the card when something is ambiguous |
| Stage | `base` | planning passed | a work | Moves the branch onto what the plan's blockers call for, or parks the work until it can |
| Stage | `development` | base passed | a work | Implements the plan on the work's branch |
| Stage | `testing` | development passed | a work | Unit tests and lint, plus agent-written tests; E2E depending on severity |
| Stage | `assessment` | testing passed | a work | Sets severity under the floor rules; can add Human Review |
| Stage | `review` | assessment passed | a work | Agentic review (an optional stage) |
| Stage | `delivery` | previous stage passed | a work | Opens or updates the PR and watches CI |
| Maintenance | `rebase` | push to base branch | a work | The base branch moved: resolves conflicts and migration collisions. The deterministic shell tries first. |
| Knowledge | `learn` | work delivered · work stuck · stage failed (before its retry or new plan) | a work | Writes down what will help later works, if anything (`KNOWLEDGE.md`). Never changes the work; a failed stage's next step waits for it |
| Knowledge | `prune` | daily timer, when a scope is due · by hand | none | Archives, merges and rewords knowledge that no longer helps |
| Maintenance | `pr-check` | 10-minute timer, while a project has PRs in review | none | Asks gh whether delivered works' PRs merged or closed (`work.pr_closed`) |
| Maintenance | `cleanup` | PR merged or closed · work cancelled, after its learn run | a work | Runs the teardown, removes the worktree and the local branch ("Cleaning up") |
| Optional | `investigate` | log alert webhook | none | Turns logs or an incident into findings; may propose a work |
| Optional | `deps-update` | cron, weekly | none | Dependency and security bumps |
| Optional | `docs-upkeep` | PR merged webhook | none | Keeps docs in step after a work is done |
| Optional | `ci-triage` | CI failed on base branch | none | Turns flaky tests or a red main branch into findings |
| Optional | `release-notes` | deployment webhook | none | Writes notes from the works merged in each deploy |

All optional job types are configured per project and are off by default. The knowledge jobs are on by default, and go after every other job. How triggers work (Event Log, Dispatcher, Scheduler) is in `TRIGGERS.md`.

## States

| Thing | States |
|---|---|
| **Work** | `proposed → active → delivered → done`, plus `waiting` (on a card answer or a human) and `cancelled` |
| **Stage** | `pending → running → passed | failed | skipped | superseded`, plus `waiting` |
| **Job** | `queued → leased → succeeded | failed | superseded`. A failed run is learned from and retried, then planned again once ("Recovering"), then the work escalates to `waiting` (needs a human). |

A `delivered` work that gets a new card goes back to `active` with a new revision.

## Monitoring (dashboard and TUI)

- **Work list:** id, title, cards, revision, current stage, status, waiting reason.
- **Work detail:**
  - a stage strip for each revision, where finished stages show passed, failed or skipped
  - the current job with its run log streaming live
  - artifacts and the timeline

## Data model

| Model | Fields |
|---|---|
| `Work` | project, environment, title, status, severity, current_revision, created_by_run |
| `WorkCard` | work, card, added_in_revision |
| `Revision` | work, number, trigger, context_snapshot, context_diff, rewind_to |
| `Stage` | work, revision, name, kind (required / optional / conditional), position, state |
| `Job` | stage (null for Work Creation), type, state, payload |
| `Run` | job, daemon, user, attempt, outcome, tokens, duration, transcript_ref |
| `Artifact` | work, revision, kind (branch / plan / pr / report / review / summary), ref or content |
| `Event` | work?, job?, run?, kind, payload, at (append-only) |

## Open questions

1. **Card edits.** Does editing or commenting on a card *already in* a work also create a revision, or only adding a card does?
2. **Removing cards.** Can a card be removed from a work, and does that create a revision too?
3. **Cards for merged works.** If a card is attached to a work that is already `done`, does the work reopen, or does a follow-up work get created and linked to it?
4. **Rewind target.** Does a new revision always go back to the first stage, or is that configurable per pipeline?
5. **Where the plan lives.** Is the plan stored on the server only, or also committed to the branch?
6. **Required stages.** Which stages are required for every project, and which only per project?
