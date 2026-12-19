# Triggers: Event Log, Dispatcher, Scheduler

How things start in the factory. The diagram's "Event Flow" band in `architecture.excalidraw` shows this; terms are defined in `WORK_ORDERS.md`.

## Principles

1. **Everything is an event.** A webhook, a daemon's result and a clock tick all become a row in the **Event Log** first.
2. **Only the Dispatcher creates jobs.** It reads events, applies rules (project settings, pipeline, current work state) and writes jobs to the Job Queue. There is one place to look when asking "why did this job start?".
3. **Tracker input is webhook-driven.** ClickUp and Slack changes arrive as webhooks and are acted on as they arrive. No cron job polls a tracker for new work.
4. **The Scheduler handles time only.** It is for things that are genuinely about the clock: expiring leases, delays, retention, scheduled jobs. It emits time events into the Event Log like any other source.
5. **No dependence on one technology.** The Dispatcher is application logic, not database triggers. How the Event Log, Job Queue and wake-ups are stored and delivered is an implementation choice we make later.

```
ClickUp ─┐
GitHub ──┤ webhooks ─▶ Normalize ─┐
Slack ───┤ (verify · dedupe)      │
Logs ────┘                        ├─▶ Event Log ─▶ Dispatcher ─▶ Job Queue ─▶ daemons claim
Daemons ── results via API ───────┤               (rules)
Scheduler ── time events ─────────┘
```

## Event sources

| Source | Arrives as | Examples |
|---|---|---|
| ClickUp | webhook | card created, updated, commented, moved |
| GitHub (Git Watcher) | webhook | push, PR opened/merged, CI finished, deployment |
| Slack (optional) | webhook | message or mention in a bound channel |
| Log alerts (later, TBD) | webhook | alert fired for a project environment |
| Daemons | API call | run succeeded / failed, question asked on a card, artifact produced |
| Scheduler | internal | lease expired, timer fired, cron tick |

**Normalize** verifies webhook signatures, drops duplicates by the external event id (so a replayed or doubled webhook becomes a no-op), and turns each payload into one common event shape tagged with its project.

## Dispatcher rules (event → action)

| Event | Action |
|---|---|
| Card created/updated, not in any work | Start or extend the **debounce timer** for that project; when it fires, queue one `work-creation` job |
| Slack message in a bound channel | Same as above |
| `work-creation` proposal accepted | Create the work (rev 1) and queue `planning` |
| Card attached to an existing work | New revision: Supersede → Context Diff → queue `planning` (delta) |
| Comment on a card whose work is `waiting` on it | Resume: queue the waiting stage's job again |
| Stage job succeeded | Queue the next stage in the pipeline (skipping disabled optional stages) |
| Run failed | Under the retry budget: start a **retry timer**, then queue again. Over it: work → `waiting` (needs a human), notify |
| Run failed, and a retry would end the same (`final`: Development was blocked) | No retry: work → `waiting` with the reason |
| A waiting work is planned again (`work.replan_requested`) | Cancel its unfinished stage jobs, stages → pending, work → `active`, queue `planning` with the last error and your note |
| Lease expired | Job goes back to `queued` |
| Push to a base branch | For each open work PR on it that no longer merges cleanly: queue `rebase` |
| PR merged | Work → `done`; if enabled, queue `docs-upkeep` |
| Deployment finished | If enabled, queue `release-notes` |
| CI failed on the base branch | If enabled, queue `ci-triage` |
| Log alert | If enabled, queue `investigate` |
| Work delivered, or `waiting` | If enabled, queue `learn`, once for each of the two |
| `learn` or `prune` answered (`knowledge.proposed`) | Check it again, then apply it; scripts and settings wait for approval |
| Daily `prune-check` timer, or a prune asked for | Queue `prune` for each scope that's due (`KNOWLEDGE.md`), and set the timer again |
| Cron tick `deps-update` | If enabled for the project, queue `deps-update` |

Every action the Dispatcher takes is itself written as an event, so a work's timeline shows why each job started.

**Debounce:** a card is often edited several times in a row. The first webhook starts a short quiet window for the project, for example 2 minutes, and each further card event restarts it. When the window passes with no new events, one `work-creation` job runs over all the changed cards. The trigger is still the webhook; the timer only delays it.

## Scheduler

**Cron tasks.** These are deterministic and run on the server; none of them is an AI job.

| Schedule (draft) | Task | What it does |
|---|---|---|
| every 30 s | `lease-reaper` | Emits `lease expired` for leases whose heartbeat stopped |
| every 1 h | `webhook-health` | Checks that ClickUp and GitHub webhooks are still registered and active, and re-registers them if needed (ClickUp disables webhooks that keep failing) |
| on boot + every 6 h | `reconcile` | Safety net only: asks ClickUp and GitHub for changes since the last event seen and **replays** any missed ones through Normalize. Duplicates are dropped there. It never creates work on its own. |
| daily | `retention-prune` | Deletes run transcripts older than the project's retention window; events and summaries stay |

**Cron-triggered job (per project, off by default):**

| Schedule (draft) | Job |
|---|---|
| weekly | `deps-update` |

**Timers.** These are one-shot delays set by the Dispatcher and fired by the Scheduler.

| Timer | Set when | Fires |
|---|---|---|
| debounce | a card or Slack event arrives | after the quiet window → `work-creation` |
| retry backoff | a run fails under budget | after the backoff → job queued again |
| `prune-check` | the daemon starts, and each time it fires | a day later → `prune` for the scopes that are due. Missed while off: at the next start |
| `pr-check` | the daemon starts, and each time it fires | 10 minutes later → a `pr-check` job for each project with delivered works whose PRs are open. A merged or closed PR → `cleanup` (WORK_ORDERS.md "Cleaning up") |

## Open questions

1. **Debounce window:** fixed, or per project? Is 2 minutes a sensible default?
2. **Cron schedules:** do the draft frequencies above work, especially the reconcile interval?
3. **Log alerts:** where would they come from? This depends on where Atlas logs end up (see `OVERVIEW.md` §3K).
4. **CI triage:** should `ci-triage` also run as a daily digest, or only when CI fails?
