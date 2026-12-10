# Software Factory — Project Overview (draft v1, 2026-11-30)

## Context

You want a multi-project version of OpenAI's "agentic software factory" (Pragmatic Engineer, Sep 2026, §3). It has a central **server** that acts as a ledger and dashboard (control panel), and **clients** that do the AI work. The client starts as a TUI, styled like lazygit or lazydocker. Atlas (`~/dev/Atlas`) is the first project; others come later.

This is the broad overview, with the decisions made so far. Terms (work order, stage, job, run) are defined in `WORK_ORDERS.md`; earlier sections still say "task" where they mean a job or a work. Specifics come later. The diagram is `architecture.excalidraw`, which you open on excalidraw.com.

---

## 1. OpenAI's factory → what you take from it

| OpenAI step | What it does | For you | When |
|---|---|---|---|
| Human defines outcome | An engineer or PM writes the goal | ClickUp card(s) | Phase 1 |
| Codex gets context | GitHub, Slack, Notion, logs, skills; docs live in the code | Cards, repo `CLAUDE.md`, logs (later) | Phase 1 |
| Codex codes + babysits CI | Iterates until tests and CI pass | Agent session in a worktree on the client | Phase 1 |
| Agentic code review | Specialist reviewer agents | A `review` task type | Phase 2 |
| Risk classification | Low-risk changes take an easier path | A **classifier** task, which is central here (see §3A) | Phase 1–2 |
| Agentic deploy | An agent babysits the rollout and feature flags | Skip. Promotion between environments stays a human step | — |
| Perf Factory / Sevbot | Watch production, propose fixes, triage incidents | `investigate` tasks that propose only, plus CI and flaky-test triage | Phase 3 |

Lessons the article states:
- CI and version control load went up about 10x.
- They say "code review and PR models make less and less sense."
- They work with an **unlimited token budget**. You do not.
- Sevbot only *proposes* fixes.
- Humans still own outcomes, approvals for prod, and on-call.

---

## 2. Architecture (refining your sketch)

```
 ┌──────────────────────────── SERVER (ledger + dispatcher, no AI) ─────────────────────────────────┐
 │ Intake (webhooks)               Core                                   Job Queue               │
 │  ClickUp ───┐                    API: claim · heartbeat · context · events · result              │
 │  GitHub ────┼─▶ Normalize        Database: projects · envs · pipelines · works · jobs · runs     │
 │  Slack (opt)┤   (verify, dedupe) Context broker: integration secrets, redaction                  │
 │  Logs (TBD) ┘        │           Notifier · Dashboard / control panel                            │
 │                      ▼                                                                           │
 │  Event Flow:  Scheduler (time) ─▶ Event Log ◀─ daemon results                                    │
 │               Event Log ─▶ Dispatcher ─▶ Job Queue  (only the Dispatcher creates jobs)           │
 │               details in TRIGGERS.md                                                             │
 └───────────────────────────────────────▲────────────────────────────────────────────────────────┘
                                         │ HTTPS + token, daemon-initiated only
 ┌───────────────────────────────────────┴────────────────────────────────────────────────────────┐
 │ CLIENT (one per machine; fresh rewrite, inspired by `cards`; details later)                     │
 │  Daemon (always running, like the tmux server):                                                 │
 │    Runner: claim → worktree → report · Agent sessions (survive detach) · Deterministic shell   │
 │  Frontends attach/detach over a local socket:  TUI (first) · GUI (later)                        │
 └─────────────────────────────────────────────────────────────────────────────────────────────────┘
```

Changes from your sketch:

1. **The "Shell" moves off the server.** A server holding git write credentials for every project and running a shell is the most attractive target in the system. Git work happens on the client, where the worktree is. The server only observes git, through webhooks and the GitHub API.
2. **Clients pull, the server never dials out.** `/connect -i ip:port` implies the server reaches clients, but laptops sit behind NAT and go to sleep. The client long-polls to claim work and POSTs its results.
3. **Leases instead of assignments.** A claimed task is held by a heartbeat lease. If the lease expires, the task goes back to `ready`. This also stops two agents from working on the same card.
4. **The server is a ledger and also a context broker.** It fetches cards and logs with its own credentials and hands clients redacted, scoped data. Integration secrets never leave the server.
5. **Events are the ledger.** An append-only events table gives you, cheaply:
   - the dashboard timeline
   - an audit trail
   - an inbox of "needs a human" items

---

## 3. Your decisions, plus my concerns about them

### A. The classifier decides task shape *and* whether a human must review
**Decided:** one classifier task, configurable per project, decides two things:
- **Granularity.** A task can be several cards together or one part of a big card.
- **Severity.** Whether a human reviewer is required. This depends on PR size and project settings.

**Concerns:**
- **An AI is deciding how much oversight it gets.** If the classifier misjudges a risky change as low-risk, nothing catches it.
  - **Suggestion:** add **deterministic floor rules** in project settings. These are path, label and size rules that always require a human, for example `*/migrations/*`, auth and settings, `helm/`, `.github/workflows/`, or a diff of more than N lines.
  - The classifier may *raise* severity above the floor but never lower it.
  - Every classifier decision is logged as an event with its reasoning, so you can audit how well it does over time.
- **Many-to-many data model.** "Multiple cards → one task" and "one card → several tasks" mean the ledger needs a `task↔card` link table, not a `card_id` column. This is cheap to do now and painful to retrofit.
- **Splitting deserves a human glance at first.** Until you trust the classifier, a split it proposes should land in the inbox for approval. This could be a per-project toggle: `auto-accept splits: off` by default.

### B. Environments = the target project's environments
**Decided:** one factory. Each project's dev, stg and prod are **data inside it**: `Environment(project, name, base branch, url, log source, policy)`. For Atlas, these map to `helm/atlas/{dev,stg,prod}-values.yaml` and `.github/workflows/{dev,stg,prod}_build_helm_release.yml`.

**Concern:** you still need *somewhere* to develop the factory without touching your real ledger. Your local instance (§3H) is that place. Once teammates depend on a hosted one, revisit this.

### C. PR gate: what must pass before an agent opens a PR
**Decided:** unit tests and lint, the E2E suite, and agent-written tests are all required. Human review depends on the classifier, the floor rules and project settings.

**Concerns:**
- **Atlas's E2E is heavy.** `Dockerfile.e2e` plus a docker-compose stack per worktree limits each laptop to about 1–2 parallel runs.
  - **Suggestion:** make the gate per-project and per-severity. Low severity runs unit tests and lint. Medium or high also runs E2E.
- **Agent-written tests can be weak.** An agent can write tests that only confirm its own mistake. The `review` task type (Phase 2) should check the tests themselves, not only the code.

### D. Secrets: the dev vault through your `op` session
**Decided:** the client runs `op inject` with your session, as `just start-redesign` does today.

**Concerns:**
- **Your `op` session can read every vault *you* can, including stg and prod.** An agent with shell access in that session can too.
  - **Mitigations:**
    - The client only injects from a fixed, dev-only template.
    - The agent's tool permissions deny `op` and reading `.env*`, as your sandbox config already does.
    - The client wipes generated `.env` files when the worktree closes.
  - **Upgrade path:** a 1Password service account scoped to the dev vault, once more people use the factory.

### E. Migrations: let them collide, fix at rebase
**Decided.**

**Suggestions:**
- Make the fix deterministic shell work, not agent improvisation:
  1. Rebase onto the base branch.
  2. Run `makemigrations --merge` or renumber.
  3. Run `makemigrations --check` and `migrate` against a fresh DB.
- The agent only steps in when that fails.
- Migration paths are also on the floor rules from §3A, so a human always sees them.

### F. Failures and ambiguity
**Decided:**
- **Ambiguous card:** the agent posts a question as a ClickUp comment, and the task waits. Intake picks up the reply and the task returns to the queue.
- **Red runs (CI or tests failing):** retry within a budget of attempts, time and tokens per project, then escalate to `needs-human`. The branch and the agent's notes are kept.

### G. Notifications, branches and cost
- **Notifications:** all channels are possible: dashboard and TUI inbox, ClickUp, GitHub review request, Slack and email. Each project chooses which, and several can be on at once. This means the Notifier is one fan-out over per-project channel settings.
- **Base and target branch:** configurable per project. Default: agents never open promotion PRs (dev→stg→prod) unless a project explicitly turns that on, and a human always merges.
- **Cost:** track only. Every run reports tokens and time, and the dashboard shows usage. There are no caps for now; your Claude plan is the cap.

### H. Hosting: your machine plus a tunnel, single user
**Decided.**

**Consequences:**
- When your machine is off, webhooks are missed. Intake needs a **reconciliation poll** on start-up to fetch ClickUp and GitHub changes since the last event seen. ClickUp also disables webhooks that keep failing.
- The tunnel exposes the webhook endpoints to the internet. Verify webhook signatures (ClickUp and GitHub both sign their payloads) and expose *only* `/webhooks/*` through it. The API and dashboard stay on localhost.
- Single user means auth can be a single token for now. Still put `user` on every run and lease, so adding a team later isn't a schema change.

### I. Extra factory jobs: all optional, per project, **off by default**
- dependency and security updates
- docs upkeep
- flaky-test and CI triage
- release notes and changelog

These are new task types whose producers are scheduled or event-driven, behind per-project toggles.

**Suggestion:** they reuse the same queue, PR gate and notifier, with no special paths. Release notes take their data from the events ledger, which is another reason to keep it complete.

### J. Client: a fresh rewrite inspired by `cards`, details much later
**Decided.** I'll keep the protocol client-agnostic so the language and TUI choice stays open.

**Shape: the tmux model.** Each machine runs one **daemon**, which is the only part that talks to the server. It holds the leases, the worktrees, the agent sessions and the deterministic shell, and it keeps working when nothing is attached. The TUI (and later a GUI) is a thin frontend that attaches to the daemon over a local socket, shows what it is doing, and can detach without stopping anything. There is no separate headless client: a daemon with nothing attached *is* headless.

- **Consequence:** the daemon is "always on" only while its machine is awake. A closed laptop lid still pauses it, and its leases expire and go back to the queue. For work that must run overnight, such as classification or log watching, run the same daemon on an always-on box.

`cards` remains the reference for:
- the lazygit-style layout
- the `Tracker` ABC
- tmux-hosted agent sessions
- worktree recipes

### J2. Conflicts between agent PRs, and retention
- **Conflicts:**
  - When the base branch moves and an open agent PR stops merging cleanly, the server queues a `rebase` task.
  - The deterministic shell tries first; the agent steps in only if that fails.
  - This is the same mechanism as migration collisions (§3E).
- **Retention:**
  - Events and run summaries are kept forever, for audit and release notes.
  - Full transcripts are pruned after a per-project window, for example 30 days.

### K. Prod logs and LLMs: a data-handling question first
Atlas logs probably contain employee data (PII):
- names
- travel details
- Entra IDs

Your org policy forbids sending PII to AI without explicit approval. Before any log source binding:
- Get that approval.
- Redact on the server, in the context broker.

**Verified about Atlas:**
- **Log format:** JSON logs go to stdout (`backend/config/settings.py:294-313`), with `CorrelationIdMiddleware`.
- **Runtime:** it runs on AWS EKS and deploys with Helm from GitHub Actions.
- **Elasticsearch/Kibana:** the chart has Elasticsearch and Kibana templates, but I found no reference to them in `prod-values.yaml`.

**Unknown:** where container stdout ends up (CloudWatch, Elasticsearch, or nowhere). Ask whoever runs the EKS cluster.

**Useful detail:** correlation IDs let an `investigate` task fetch exactly one request's log lines instead of a window of everything.

---

## 4. Scaling: where it will actually hurt

The server is not the bottleneck: one user and a few projects fit easily in a small Postgres database. The real limits:

| Bottleneck | Mitigation |
|---|---|
| Your Claude plan's rate limits | Concurrency cap per client; usage tracked per run |
| Laptop capacity: an Atlas worktree means a compose stack, plus E2E | Cap of 1–2 parallel runs; E2E gated by severity |
| CI minutes (OpenAI saw about 10x) | The local gate runs before any push; limit pushes per PR |
| Your review attention | Floor rules plus classifier severity; `review` task type |
| ClickUp and GitHub rate limits, missed webhooks | Webhooks, server cache, reconciliation poll |
| Retrofitting multi-project or multi-user | `project_id` and `user` on every row from day one; task↔card many-to-many |

**Deliberately not building yet**, each with a clear trigger for when to add it:
- Redis or Celery: the queue is a Postgres table using `FOR UPDATE SKIP LOCKED`.
- Microservices.
- Agentic deploy.

---

## 5. Security baseline (even for the PoC)

- **Auth and exposure:** token auth; only the webhooks are exposed through the tunnel, and their signatures are verified.
- **Secrets:** integration secrets are encrypted on the server and never sent to clients.
- **What agents can't do:** merge into protected branches, trigger stg or prod deploys, or read non-dev vaults.
- **Results:** idempotent, keyed by lease ID.
- **Audit:** every agent action is an event.
- **Redaction:** applied to every piece of production context.

---

## 6. Suggested server stack

- **Server:** Django + DRF + Postgres. It is the same stack as Atlas, which you know well. Webhooks are plain DRF views.
- **Dashboard:** Django admin is enough for project settings at first. Build a custom dashboard when the inbox and timeline outgrow it.
- **Client:** language and TUI framework undecided, to be settled later (§3J). The protocol is plain HTTPS + JSON, so any choice works.

---

## 7. Rough data model (names only)

| Model | Fields |
|---|---|
| `Project` | |
| `Environment` | project, name, base_branch, url, log_source, policy |
| `ProjectSettings` | per project: classifier config, floor rules, PR gate per severity, retry budget, notification channels, optional jobs (all off), auto-accept splits |
| `Binding` | project, kind (clickup/github/logs/slack/email), config, secret_ref |
| `Card` | external tracker ref |
| `Work`, `WorkCard`, `Revision`, `Stage`, `Job`, `Artifact` | see `WORK_ORDERS.md` |
| `Lease` | job, daemon, expires_at |
| `Run` | job, daemon, user, attempt, outcome, tokens, duration |
| `Event` | append-only: work/job/run, kind, payload, at |
| `Client` | user, name, capabilities, last_seen |

Work, stage and job states are in `WORK_ORDERS.md`.

---

## 8. Phased roadmap

**0. Set up**
- `git init` the repo (see the note below).
- Write the overview and diagram.

**1. Server vertical slice (Atlas only)**
- Intake: ClickUp webhook plus reconciliation, producing tasks in `triage`.
- Settings and the queue in Django admin.
- Leasing API.
- Events.
- A throwaway script client to prove the protocol. The real client comes later.

**2. Classifier + PR loop**
- `classify` tasks: split cards into tasks, and assign severity with floor rules.
- The PR gate per severity.
- Retry and escalate.
- Ask questions through ClickUp comments.
- The notifier.

**3. Real client**
- The daemon, plus the TUI frontend that attaches to it, inspired by `cards`.

**4. Second project**
- Prove multi-project.
- `review` task type.

**5. Optional jobs and production feedback**
- The optional jobs: deps, docs, CI triage, release notes.
- `investigate` tasks fed from logs, once the approval and log location are sorted.

---

## 9. Still open (for later conversations)

1. Classifier inputs: what context it sees, which model it uses, and which machine's daemon runs it while your laptop is off.
2. Floor rules for Atlas: which paths, labels and sizes always need a human.
3. Logs: who owns the approval for sending Atlas data to an LLM, and where EKS stdout goes.
4. The data contract between server and client (the API shape), the first specific to design.
5. Seed data for agent worktree DBs. Atlas's `just setup` imports real Entra users.
6. Model and effort choice per task type.

**Repo note:** `~/dev/software-factory` currently sits inside your home-directory dotfiles git repo (its `git log` shows the `:wrench:` dotfile commits). Run `git init` there, or add the folder to the dotfiles ignore list.

---

## 10. Diagram: `architecture.excalidraw`

A monochrome wireframe. Open it at excalidraw.com (File → Open, or drag the file in).

- **Server:** Intake → Core (API, Context Broker, Database with Events, Notifier, Dashboard) ↔ Task Queue.
- **Client:** one per machine. The Daemon holds the Runner, the Agent Sessions and the Deterministic Shell. The TUI (and later a GUI) attaches to it over a local socket.
- **Link:** the daemon talks to the server over HTTPS. The daemon starts every connection; the server never calls in.
- **External:** Agent Sessions talk to Claude; the shell pushes to GitHub.
- **Line styles:** dashed boxes are later or optional.

---

## Sources

- OpenAI factory: the Pragmatic Engineer article, §3 only (§4 onward is paywalled).
- Atlas facts: read from `backend/config/settings.py`, `helm/atlas/` and `.github/workflows/`.
- `cards` facts: read from its `CLAUDE.md` and README.
- Anything marked Unknown or TBD still needs a human to confirm.
