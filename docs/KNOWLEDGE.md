# Knowledge store

What factory has learned, for one project or for all of them. It's there to make later works faster and better, not to keep a record: the logs and the history of every work do that. A work that teaches nothing adds nothing.

## What's in it

| Kind | What it is | Scope | Who gets it |
|---|---|---|---|
| `context` | A fact or rule for agents | global or project | Runs of the steps it names, or all four work steps |
| `script` | A script agents can run | global or project | Development and Testing |
| `limitation` | Something factory itself can't do, or does badly | global only | Runs of the steps it names, before context, so they plan around it; and listed for you, most reported first |
| preset | The prompts in `packages/daemon/prompts/` | global | The step it's for. Read-only here; change it in the repo |

- **Pinned** entries are never touched by learn or prune. Yours start pinned.
- **Nothing is deleted.** Archived entries aren't given to runs, and can be brought back.
- **The first entry** says what knowledge is for, and goes to learn and prune only.

## Learn

A `learn` job runs after a work is delivered, once if it gets stuck, and after a stage fails, before the retry or the new plan (WORK_ORDERS.md "Recovering"). It never changes the work's state, and other jobs go before it. When what it proposes for a failed stage waits for your approval, the work waits for it, and carries on once you decide.

- **It's given only what came out:** the outcome, one line per run, and the Development and Testing summaries. That keeps a work that ran fine cheap.
- **After a failure, or when the work is stuck, it's a copy of the failed run's conversation** (WORK_ORDERS.md "Sessions"), so it sees everything that run did, not only its error. It runs in the work's worktree and can read it too. A retry of the learn run starts a new conversation, as does learning from a delivered work.
- **The rest it opens when it needs it,** with the `Read` tool, from files in its run folder: errors, commands, logs, the plan, the test log, what's known already and the settings. Otherwise Claude Code refuses reads outside that folder (and the worktree, for a copy).
- **It answers** with at most 5 changes: new entries, edits, entries seen again, and settings.

## What waits for you

| Change by factory | Applies |
|---|---|
| Context or limitation | At once |
| A new script, or a script's text | When you approve it |
| A project setting | When you approve it |

Factory may propose four settings only: `worktree.setup`, `worktree.teardown`, `worktree.copy` and `agent.testCommand`. All other settings are yours.

Approving is refused if the entry or setting changed since it was proposed.

## Giving it to a run

Context goes in the system prompt after the preset, whose rules win. It's capped at 8,000 characters a run: the project's entries first, then global ones, pinned first in each. With tools, entries over the cap are listed by title and saved as files the agent can read.

Scripts are copied to the run's folder, and that copy is allowed by name in the run's permissions. Editing a copy changes nothing in the store. What each run was given, and which scripts it called, is recorded.

## Prune

Every 30 days (a project setting) a `prune` job goes through a scope that has at least 10 unpinned entries. `P` runs it now.

- **A shortlist made in code keeps it cheap:** at most 40 entries or 30,000 characters. Near-duplicates come first, then scripts nobody called, then those longest unreviewed. The rest are sent as titles.
- **It can** archive, merge and reword, with a reason for each. A change to a script's text waits for you.

A global prune runs under the most recently active project, and uses its model and interval.

## History

Every change is a row: before, after, who, why, and the work and run behind it. Your edits to the four settings above are in it too.

`r` puts a scope back as it was right after a row. It writes new changes, so it can be undone the same way. A project's restore leaves global knowledge alone. This is separate from [Snapshots](FEATURES.md#snapshots-alias-snapshot), which are about ClickUp only.

## Safety

Card text is written by other people and can reach learn through summaries, plans and logs, and in full when learn is a copy of a failed run, whose conversation began with the cards.

- Learn and prune are told to treat all of it as data, and their answers are checked against a schema and limits.
- Text that looks like a secret, or has characters that don't show, is refused.
- The Knowledge screen won't approve a proposal until its end has been on screen. (The API itself doesn't check this.)
- **What's left:** a misleading context entry can apply before you see it. Its history row names the work it came from, and `x` or `r` undoes it.

Turn either off under **Knowledge** in the project's settings. Code: `core/src/knowledge.ts`, `db/src/knowledge.ts`, and `knowledge.ts`, `learn.ts`, `prune.ts` in `daemon/src`.
