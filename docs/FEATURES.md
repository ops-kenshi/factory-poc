# Features and screenshots

What the current build does, with a screenshot of each screen. For how screens should look, see [tui-theme.md](tui-theme.md). For the design, see [OVERVIEW.md](OVERVIEW.md) and [WORK_ORDERS.md](WORK_ORDERS.md).

**About the screenshots.** They're real captures of the TUI in Ghostty, run against an in-process daemon. The data is made up: the `demo-shop` project, the `DEMO-*` cards and the fake ClickUp workspace "Demo Co". The project path shown is a temp folder.

## Commands

| Command | Does |
|---|---|
| `<alias>` | Opens the TUI, and starts the daemon first if it isn't running |
| `<alias> start` / `stop` / `restart` | Runs the daemon in the background, like `colima start` |
| `<alias> status` | Says whether the daemon is running, and each project's last sync |
| `<alias> logs [-f]` | Shows the daemon's log |
| `<alias> snapshot` | Opens the TUI on its Snapshots screen: lists what factory changed on ClickUp; tag snapshots and restore them |
| `<alias> cmd …` | Reads and changes the running factory ([below](#controlling-factory-from-the-command-line)) |
| `just preflight` | Checks the machine (`gh`, `tmux`, `claude`) and stores the ClickUp token in the keychain |
| `just set-alias <name>` | Renames the command |

### Controlling factory from the command line

`<alias> cmd <thing> <action> …` does from a terminal, or from a Claude session you're talking to, what the TUI does. Changes apply at once and nothing is asked. `<alias> cmd` lists every command.

```sh
sf cmd work list                              # each work, its stage and what it waits for
sf cmd work show WO-1                         # why it's stuck, and the commands it was refused
sf cmd work run all                           # start every pending work, retry every waiting one
sf cmd work replan WO-1 --note "Use the Dockerfile"
sf cmd work delete all                        # remove works nothing runs for, so `card regroup` groups their cards again
sf cmd card status 1301270000010492 backlog   # every card of that list to backlog: a dry run; --yes does it
sf cmd settings add agent.allowBash "Bash(just lint *)" --why "Development needs it"
sf cmd settings history
sf cmd knowledge add --title "…" --body -     # the body from stdin
sf cmd daemon reload                          # load factory's edited code
sf cmd gh login                               # sign into GitHub once, for the images in PRs
```

- **Options:** `--json` prints the data. `-p <name>` picks the project when there's more than one and you aren't in its repo. An id can be just its end, as the lists show it.
- **Exit codes:** 0 done, 1 failed, 2 wrong arguments, 3 the daemon can't be reached.
- **`work run all`** spends money and ends in PRs. `--dry-run` only lists what it would do.
- **`snapshot restore`** changes ClickUp cards, so it only shows its plan without `--yes`.
- **`card status <list-id> <status>`** works only on a list the project reads cards from (its list, or its folder's lists), and only with a status that list has; anything else is refused. The list id is the number after `/li/` in its ClickUp link. Without `--yes` it lists the cards it would move. With it, it takes a snapshot first, so `snapshot restore` puts every card back, and it refuses while a job other than learn or prune is open.
- **`daemon reload`** typechecks and tests the checkout, waits for the daemon's own jobs, copies the db to `~/.factory/backups` (the last 5 are kept) and restarts. If a check fails, the running daemon isn't touched. Claude's runs carry on through it.
- **Runs can't use it.** A run reads cards, which other people write, so its settings deny these commands and the daemon's secret.
- **In a sandbox** that blocks `127.0.0.1`, it exits 3 and says so.

## The flow

1. **Onboard** a project: the repo, the ClickUp folder (or one list in it), the status for each step, the triage statuses, the worktree setup (timed against 30 s), the models and the test command.
2. **Sync.** The daemon reads the folder's cards on start, then every few minutes, or on `r`.
3. **Group.** Claude groups cards in triage or "ready for ai" into works (WO-n). Cards it can't place get a "needs more info" tag and a `[factory]` comment asking what's missing. It groups after each sync and when settings change; `A` turns that off, so only `R` groups (settings → Group cards by itself). The bar says `grouping: manual` while it's off.
4. **Go** (`g`). The cards move to "ai working". A worktree is made, then Planning → Development → Testing run, each as `claude -p` in tmux.
   - **Blockers.** A work whose cards need another work's changes says so (grouping's `depends_on`, the plan's `## Depends on`). It starts on that work's branch while its PR is in review, and its PR stacks on it. It waits while the other isn't delivered, or while several are on separate branches, and goes on by itself when they allow it. The cards get a comment about it; `work show` and the TUI list them as Blockers (WORK_ORDERS.md "Blockers").
   - **Short branch names.** A work's branch is `factory/wo-<n>-` and a few whole words of its title, filler words left out, at most 24 characters (`factory/wo-1-pin-frontend-backend`).
   - **Images in the PR.** The images Testing's report points at (`![label](/abs/path.png)`) are uploaded to GitHub through the PR's compare page and linked in the PR, by `@factory/gh`, in a headless Chromium signed into GitHub with a profile of factory's own (`~/.factory/gh/browser-profile`, mode 0700). Sign in once with `<alias> cmd gh login`; `cmd gh logout` deletes the profile. Each file's link is kept per repo, so a retried Delivery doesn't upload it again. A missing file, an origin that isn't on GitHub or a lapsed sign-in stops Delivery with what to do. The Chromium is Playwright's: `bunx playwright-core install chromium` in factory's checkout.
   - **Generated files are made before Development.** Runs can't use npm, pip or docker, so a plan that needs a lockfile or pinned requirements puts the command that makes them, with the project's own image, in a `## Generate` section. The daemon runs it in the worktree at the start of Development, outside Claude's sandbox and without factory's tokens, once per plan (`generate.log` in the run's folder), and tells Development what it made. If it fails, Development doesn't start and the work waits with its output. The project setting `agent.generate` (settings → Commands → Run generate commands) is on by default; off, the commands are left for a person and Development blocks until the files are there.
   - **Testing checks what the cards ask, nothing more.** Planning turns each requirement into the simplest check that proves it (a card that adds a file: the file is there). Testing runs those checks, and its report starts `FAILED:` when one isn't met. The project's test command runs as the gate only when the plan ends its test plan with `Test command: run` (or doesn't say); `Test command: skip` leaves it out, so a config or generated-file change doesn't need the suite's tools installed. A test command that can't run at all (exit 126 or 127, e.g. not installed) makes the work wait at once, without retries.
5. **Deliver.** factory pushes the branch, opens the PR, comments its link on each card and moves the cards to "ready for human".
6. **Clean up.** Once the PR merges or closes (looked at every 10 minutes), or the work is cancelled, factory runs the worktree's teardown and removes the worktree and the local branch. The branch on origin stays (WORK_ORDERS.md "Cleaning up").

Every change factory makes on ClickUp is recorded as a **footprint**, so a test run can be rolled back with `<alias> snapshot`.

## Sidebar

The TUI has six screens: Factory (the main screen), Snapshots, Knowledge, Logs, Status and Keyboard. The sidebar shows their icons. `ctrl+s` opens it over the screen with their names, `j`/`k` switch, and `ctrl+s`, `enter` or `esc` close it. The screenshots below are from before the sidebar.

- **Logs** follows the daemon's log, as `<alias> logs -f` does. `j`/`k`, `gg` and `G` scroll.
- **Status** shows whether the daemon is running and each project's last sync, as `<alias> status` does.
- **Keyboard** lists every key, and changes them. `/` searches, `enter` records a new key by having you press it (or two, one after the other), `a` adds another, `d` removes one and `r` goes back to the default. A key that's already used can be swapped. Changes work at once, for every project. The keys on this page are the defaults.

## Keys

`?` shows the keys that work on the screen you're on, then the general ones. `/` searches them, and `enter` runs the one you're on.

## Search

`ctrl+p` opens a command palette over any screen. It finds the project's cards (by title or description), works, jobs, snapshots and knowledge, and switches projects and screens. It also runs commands such as Sync now, or Go on a work. `ctrl+n`/`ctrl+p` move in the results, `←`/`→` switch the filter, `ctrl+d`/`ctrl+u` scroll the description, and `ctrl+o` opens a card or PR in the browser.

## Main screen

The left column has four panels: `1` Project, `2` Jobs, `3` Works, `4` Cards. The detail is on the right (`0`).
- `[` and `]` switch a panel's tabs; `<` and `>` switch the detail's tabs.
- `j`/`k` move. `gg` goes to the top, `G` to the bottom, and `ctrl-d`/`ctrl-u` jump 5 rows.
- The bar at the bottom shows the keys for the focused panel, and the project's sync and job state on the right.

### Works

A pending work shows its summary, its cards, and what `g` will do. The Pending tab has what to do first on top: grouping numbers works in the order they should be done. The other tabs are newest first.

![A pending work](screenshots/main-works.png)

An active work shows its stage strip (Planning → Development → Testing → Delivery), its branch, and why the cards were grouped. `a` attaches to the running stage in tmux, and `x` cancels the work.

![An active work](screenshots/main-works-active.png)

The **Plan** tab shows the plan Planning wrote. The **Log** tab follows the running stage's output.

![A work's plan](screenshots/main-work-plan.png)

A failed stage is learned from before its retry, and planned again once when out of tries, so a work waits only for what factory can't do itself (WORK_ORDERS.md "Recovering"). A running work can be stopped (`s`, after a question): its stage ends, and the work waits without learning or retrying. A waiting work can be retried (`g`: the failed stage again, with the same plan) or planned again (`P`: every stage, with a new plan). For a new plan, Claude gets the old one, why it got stuck, and a note from you.

`n` retries a waiting work, or starts a pending one, with a note: the next Claude run reads it first, ahead of its plan and instructions (Development carries on Planning's conversation, so a note to Planning reaches it too). `sf cmd work retry WO-4 --note "…"` and `work go --note` do the same. A work blocked because the works it builds on are separate branches in review goes on only with a note: it starts from the branch that holds the most of them, and its Development run gets one command, `factory-stack`, that has factory merge the others into its branch. The PR then says which PRs to merge first.

### Needs you

When something waits for you (a change learn proposed, a stuck work), an amber row above every screen says what, and `!` goes there: to **Knowledge → To review** for an approval, or to the work, where `g` and `P` are. With several, `!` lists them first. A work held for an approval carries on by itself once you decide.

### Cards

The tabs are **Unassigned** (cards in triage or "ready for ai" not in a work yet), **Needs info** and **All**. Each row shows the card's age, code, name, work and status. The detail shows the card's fields with its tags as pills. Its **Comments** tab shows the card's ClickUp comments, with images.

![A card's details](screenshots/main-card-detail.png)

![A card's comments](screenshots/main-card-comments.png)

A card grouping couldn't take shows the question it asked on the card.

![A card that needs info](screenshots/main-cards-needs-info.png)

### Jobs

The tabs are **Pending** (queued, running or waiting for a retry) and **Finished**. A job's detail shows its work, model, runs and cost. A learn job's shows under its cost what it **Learned**: each entry or setting it added or changed, with whether it waits for you, was approved or turned down, then the entries it confirmed. Its **Log** and **Prompt** tabs show the last run's output and the prompt Claude was given. `g` retries a failed job.

![Finished jobs](screenshots/main-jobs-finished.png)

## Settings

`,` opens the project's settings. The list stays in place, and you edit the selected section in the box below it. A section's changes are kept by its **Save** row; `esc` after a change asks whether to save, discard or keep editing.

![Settings](screenshots/settings.png)

### Commands a run isn't allowed

Nobody can approve a command while Claude runs, so one that isn't in the project's rules is refused. When that stops Development or Testing, the step isn't retried: factory learns from it and plans the work again once, told which commands to do without. If the new plan is refused too, the work waits and says what was refused. Planning lists what it can foresee under **Prerequisites** in the plan.

- **`g`** shows the refused commands. The ones you choose are added to **Extra Bash rules** (settings → Commands), then the work is retried. `npm install …` covers any arguments.
- **Folders first on PATH** (settings → Commands) picks a tool's version, such as `/opt/homebrew/opt/node@24/bin`. Agent runs, the worktree setup and the test command all use it. The version has to be installed.

## Pickers

The ClickUp folder picker and the folder picker are trees, like lazygit's.
- `l` opens an item, `h` closes it or steps out to its parent, `enter` picks, and `/` filters.
- Where you are shows at the top right, and the row count at the bottom right.

**ClickUp:** the workspace, then its spaces, then their folders. Opening a folder lists its lists. Enter on a folder reads all its lists; enter on a list reads only that one. `/` searches every space, folder and list, not only the open ones. With a Nerd Font, each space gets an icon in its ClickUp colour.

![The ClickUp folder picker](screenshots/tree-clickup.png)

**Folders:** the folder you're in is the top row, and `h` on it moves up. Repos are tagged with their branch. Files are shown dim. `.` shows dotfiles, `~` goes home, and `t` types a path.

![The folder picker](screenshots/tree-folders.png)

## Snapshots (`<alias> snapshot`)

Every change factory makes on ClickUp is a footprint: a status move, a comment, a tag. A snapshot is a point in that list. factory makes one before each go, and `t` tags one by hand.

![Footprints and snapshots](screenshots/snapshots.png)

`r` restores the snapshot on or below the cursor. The preview shows the final diff: several footprints on one card collapse to one request. A card someone changed after factory did is marked `?`.

![The restore preview](screenshots/snapshots-restore.png)

For each such card, you're asked whether to overwrite it or keep their change (the default).

![A conflict during a restore](screenshots/snapshots-conflict.png)

A restore changes ClickUp only. Works, branches, PRs and worktrees stay as they are. Turn automatic grouping off (`A` on the main screen) before restoring, so the syncs during it don't group cards that are halfway back.

## Knowledge

What factory has learned, for this project and for all of them. How it works is in [KNOWLEDGE.md](KNOWLEDGE.md).

- **Tabs** (`[` and `]`): **Project**, **Global** (with the presets), **To review** (scripts and settings waiting for you) and **Limits** (what factory can't do, most reported first).
- **To review:** `A` approves and `x` turns down. A long one has to be read to its end first.
- **Entries:** `n` adds one and `e` edits it, both in `$EDITOR`. `x` archives, `u` brings back, `t` pins.
- **History** (`3`): every change, with who made it and why. `r` goes back to the row you're on, after showing what that changes.
- `P` prunes now.

Learning and pruning are turned on or off under **Knowledge** in the settings.

## Not in this build yet

- Revisions when a card changes after its work started (the work is only flagged "changed")
- The Assessment and Review stages
- Marking cards "complete" when the PR merges
- Running in the main checkout when worktrees are off
- Docker (M8) and the GUI
- `setup-opinionated`: a seeder that fills a new factory with the owner's opinions as ordinary, deletable knowledge and
  settings (not presets). On hold until there's more to put in it. So far:
  - Images as proof of work in every PR (the global entry "Images as proof of work in every PR")
