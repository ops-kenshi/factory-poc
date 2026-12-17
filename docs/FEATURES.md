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
| `just preflight` | Checks the machine (`gh`, `tmux`, `claude`) and stores the ClickUp token in the keychain |
| `just set-alias <name>` | Renames the command |

## The flow

1. **Onboard** a project: the repo, the ClickUp folder, the status for each step, the triage statuses, the worktree setup (timed against 30 s), the models and the test command.
2. **Sync.** The daemon reads the folder's cards on start, then every few minutes, or on `s`.
3. **Group.** Claude groups cards in triage or "ready for ai" into works (WO-n). Cards it can't place get a "needs more info" tag and a `[factory]` comment asking what's missing.
4. **Go** (`g`). The cards move to "ai working". A worktree is made, then Planning → Development → Testing run, each as `claude -p` in tmux.
5. **Deliver.** factory pushes the branch, opens the PR, comments its link on each card and moves the cards to "ready for human".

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

### Cards

The tabs are **Unassigned** (cards in triage or "ready for ai" not in a work yet), **Needs info** and **All**. Each row shows the card's age, code, name, work and status. The detail shows the card's fields with its tags as pills. Its **Comments** tab shows the card's ClickUp comments, with images.

![A card's details](screenshots/main-card-detail.png)

![A card's comments](screenshots/main-card-comments.png)

A card grouping couldn't take shows the question it asked on the card.

![A card that needs info](screenshots/main-cards-needs-info.png)

### Jobs

The tabs are **Pending** (queued, running or waiting for a retry) and **Finished**. A job's detail shows its work, model, runs and cost. Its **Log** and **Prompt** tabs show the last run's output and the prompt Claude was given. `r` retries a failed job.

![Finished jobs](screenshots/main-jobs-finished.png)

## Settings

`,` opens the project's settings. The list stays in place, and you edit the selected section in the box below it.

![Settings](screenshots/settings.png)

### Commands a run isn't allowed

Nobody can approve a command while Claude runs, so one that isn't in the project's rules is refused. When that stops Development, the work waits at once, without a retry, and says what was refused. Planning lists what it can foresee under **Prerequisites** in the plan.

- **`r`** shows the refused commands. The ones you choose are added to **Extra Bash rules** (settings → Commands), then the work is retried. `npm install …` covers any arguments.
- **Folders first on PATH** (settings → Commands) picks a tool's version, such as `/opt/homebrew/opt/node@24/bin`. Agent runs, the worktree setup and the test command all use it. The version has to be installed.

## Pickers

The ClickUp folder picker and the folder picker are trees, like lazygit's.
- `l` opens an item, `h` closes it or steps out to its parent, `enter` picks, and `/` filters.
- Where you are shows at the top right, and the row count at the bottom right.

**ClickUp:** the workspace, then its spaces, then their folders. Opening a folder lists its lists. With a Nerd Font, each space gets an icon in its ClickUp colour.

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

A restore changes ClickUp only. Works, branches, PRs and worktrees stay as they are.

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
- Removing a finished work's worktree and branch
- Running in the main checkout when worktrees are off
- Docker (M8) and the GUI
