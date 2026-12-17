# Features and screenshots

What the current build does, with a screenshot of each screen. For how screens should look, see [tui-theme.md](tui-theme.md). For the design, see [OVERVIEW.md](OVERVIEW.md) and [WORK_ORDERS.md](WORK_ORDERS.md).

**About the screenshots.** They are text frames of the real TUI, rendered headless by OpenTUI's test renderer against an in-process daemon. The data is made up: the `demo-shop` project, the `DEMO-*` cards and the fake ClickUp workspace "Demo Co".
- Colours and Nerd Font icons don't show in text. The frames were taken with icons off.
- Runs of empty rows are cut down to one.
- The project path is a temp folder.

## Commands

| Command | Does |
|---|---|
| `<alias>` | Opens the TUI, and starts the daemon first if it isn't running |
| `<alias> start` / `stop` / `restart` | Runs the daemon in the background, like `colima start` |
| `<alias> status` | Says whether the daemon is running, and each project's last sync |
| `<alias> logs [-f]` | Shows the daemon's log |
| `<alias> snapshot` | Lists what factory changed on ClickUp; tag snapshots and restore them |
| `just preflight` | Installs what factory needs, sets up the repo, and checks the credentials |
| `just set-alias <name>` | Renames the command |

## The flow

1. **Onboard** a project: the repo, the ClickUp folder, the status for each step, the triage statuses, the worktree setup (timed against 30 s), the models and the test command.
2. **Sync.** The daemon reads the folder's cards on start, then every few minutes, or on `s`.
3. **Group.** Claude groups cards in triage or "ready for ai" into works (WO-n). Cards it can't place get a "needs more info" tag and a `[factory]` comment asking what's missing.
4. **Go** (`g`). The cards move to "ai working". A worktree is made, then Planning → Development → Testing run, each as `claude -p` in tmux.
5. **Deliver.** factory pushes the branch, opens the PR, comments its link on each card and moves the cards to "ready for human".

Every change factory makes on ClickUp is recorded as a **footprint**, so a test run can be rolled back with `<alias> snapshot`.

## Main screen

The left column has four panels: `1` Project, `2` Jobs, `3` Works, `4` Cards. The detail is on the right (`0`).
- `[` and `]` switch a panel's tabs; `<` and `>` switch the detail's tabs.
- `j`/`k` move. `gg` goes to the top, `G` to the bottom, and `ctrl-d`/`ctrl-u` jump 5 rows.
- The bar at the bottom shows the keys for the focused panel, and the project's sync and job state on the right.

### Works

A pending work shows its summary, its cards, and what `g` will do.

```text
╭ [1]─Project ────────────────────────────────────────────────╮╭ [0]─WO-3 ──────────────────────────────────────────────────── Overview · Log · Plan ╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/dem ││  Pending  Rename Clients to Customers  1 card · made 2hr ago                        │
╰─────────────────────────────────────────────────────────────╯├─────────────────────────────────────────────────────────────────────────────────────┤
╭ [2]─Jobs ─────────────────────────────── Pending · Finished ╮│ Renames the nav entry and page titles.                                              │
│ --   Grouping                                      queued · ││                                                                                     │
│ 12m  Development · WO-1                                   \ ││ Cards                                                                               │
╰───────────────────────────────────────────────── 2 pending ─╯│   DEMO-104 Rename 'Clients' to 'Customers' in the nav                               │
╭ [3]─Works ───────────────────────── Pending · Active · Done ╮│                                                                                     │
│ --   WO-3 Rename Clients to Customers              1 card   ││ g starts it: cards to “ai working”, a worktree, Planning → Development → Testing,   │
│                                                             ││ then a pushed branch and a PR.                                                      │
│                                                             ││                                                                                     │
╰──────────────────────────────────────────────────── 1 of 3 ─╯│                                                                                     │
╭ [4]─Cards ─────────────────── Unassigned · Needs info · All ╮│                                                                                     │
│ No cards in “triage”, “ready for ai” waiting for a work.    ││                                                                                     │
│                                                             ││                                                                                     │
╰─────────────────────────────────────────────────────────────╯╰─────────────────────────────────────────────────────────────────────────────────────╯
 j/k move · [/] tab · </> detail tab · J/K scroll detail · enter details · o open · g go · x cancel   [ demo-shop · synced 2m ago · grouping cards… ]
```

An active work shows its stage strip (Planning → Development → Testing → Delivery), its branch, and why the cards were grouped. `a` attaches to the running stage in tmux, and `x` cancels the work.

```text
╭ [1]─Project ────────────────────────────────────────────────╮╭ [0]─WO-1 ──────────────────────────────────────────────────── Overview · Log · Plan ╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/dem ││  Active  CSV export for orders  2 cards · factory/wo-1-csv-export · made 3hr ago    │
╰─────────────────────────────────────────────────────────────╯├─────────────────────────────────────────────────────────────────────────────────────┤
╭ [2]─Jobs ─────────────────────────────── Pending · Finished ╮│ ✓ Planning ─ \ Development 12m ─ · Testing ─ · Delivery                             │
│ --   Grouping                                      queued · ││                                                                                     │
│ 12m  Development · WO-1                                   - ││ Adds a CSV export to the orders page and shows the button on mobile.                │
╰───────────────────────────────────────────────── 2 pending ─╯│                                                                                     │
╭ [3]─Works ───────────────────────── Pending · Active · Done ╮│ Both cards touch the same export button.                                            │
│ 12m  WO-1 CSV export for orders                   2 cards - ││                                                                                     │
│                                                             ││ Cards                                                                               │
│                                                             ││   DEMO-101 Add CSV export to the orders page                                        │
│                                                             ││   DEMO-102 Export button is hidden on mobile                                        │
│                                                             ││                                                                                     │
│                                                             ││ a attaches to the running stage (q, esc or ctrl-c come back). x cancels.            │
│                                                             ││                                                                                     │
╰──────────────────────────────────────────────────── 1 of 3 ─╯│                                                                                     │
╭ [4]─Cards ─────────────────── Unassigned · Needs info · All ╮│                                                                                     │
│ No cards in “triage”, “ready for ai” waiting for a work.    ││                                                                                     │
│                                                             ││                                                                                     │
╰─────────────────────────────────────────────────────────────╯╰─────────────────────────────────────────────────────────────────────────────────────╯
 j/k move · [/] tab · </> detail tab · J/K scroll detail · enter details · o open · a attach · x can  [ demo-shop · synced 2m ago · grouping cards… ]
```

The **Plan** tab shows the plan Planning wrote. The **Log** tab follows the running stage's output.

```text
╭ [1]─Project ────────────────────────────────────────────────╮╭ [0]─WO-1 ──────────────────────────────────────────────────── Overview · Log · Plan ╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/dem ││ WO-1 CSV export for orders  plan                                                    │
╰─────────────────────────────────────────────────────────────╯├─────────────────────────────────────────────────────────────────────────────────────┤
╭ [2]─Jobs ─────────────────────────────── Pending · Finished ╮│ ## Goal                                                                             │
│ --   Grouping                                      queued · ││ Export the orders table as CSV.                                                     │
│ 12m  Development · WO-1                                   | ││                                                                                     │
╰───────────────────────────────────────────────── 2 pending ─╯│ ## Steps                                                                            │
╭ [3]─Works ───────────────────────── Pending · Active · Done ╮│ 1. Add `toCsv(rows)` in `src/export.ts`.                                            │
│ 12m  WO-1 CSV export for orders                   2 cards | ││ 2. Add the Export button.                                                           │
│                                                             ││ 3. Show it on small screens.                                                        │
│                                                             ││                                                                                     │
╰──────────────────────────────────────────────────── 1 of 3 ─╯│                                                                                     │
╭ [4]─Cards ─────────────────── Unassigned · Needs info · All ╮│                                                                                     │
│ No cards in “triage”, “ready for ai” waiting for a work.    ││                                                                                     │
│                                                             ││                                                                                     │
╰─────────────────────────────────────────────────────────────╯╰─────────────────────────────────────────────────────────────────────────────────────╯
 h back · [/] tab · o open · a attach · x cancel · s sync · R regroup · , settings · p projects · q   [ demo-shop · synced 2m ago · grouping cards… ]
```

### Cards

The tabs are **Unassigned** (cards in triage or "ready for ai" not in a work yet), **Needs info** and **All**. Each row shows the card's age, code, name, work and status. The detail shows the card's fields with its tags as pills. Its **Comments** tab shows the card's ClickUp comments, with images.

```text
╭ [1]─Project ────────────────────────────────────────────────╮╭ [0]─Card ────────────────────────────────────────────────── Overview · Comments (1) ╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/dem ││  ai working  Export button is hidden on mobile  DEMO-102 · updated 2hr ago          │
╰─────────────────────────────────────────────────────────────╯├─────────────────────────────────────────────────────────────────────────────────────┤
╭ [2]─Jobs ─────────────────────────────── Pending · Finished ╮│ Status      ai working                                                              │
│ --   Grouping                                      queued · ││ Step        ai working                                                              │
│ 12m  Development · WO-1                                   \ ││ Tags         frontend   bug                                                         │
╰───────────────────────────────────────────────── 2 pending ─╯│ Code        DEMO-102                                                                │
╭ [3]─Works ───────────────────────── Pending · Active · Done ╮│ List        L1                                                                      │
│ 12m  WO-1 CSV export for orders                   2 cards \ ││ Updated     12/17/2026, 10:54:40 AM                                                 │
│                                                             ││ Synced      4s ago                                                                  │
│                                                             ││ Link        https://app.clickup.com/t/102                                           │
│                                                             ││ Work        WO-1                                                                    │
│                                                             ││                                                                                     │
│                                                             ││ o opens it in the browser.                                                          │
╰──────────────────────────────────────────────────── 1 of 3 ─╯│                                                                                     │
╭ [4]─Cards ─────────────────── Unassigned · Needs info · All ╮│                                                                                     │
│ 1hr  DEMO-101 Add CSV export to the o…  WO-1 · ai working \ ││                                                                                     │
│ 2hr  DEMO-102 Export button is hidden   WO-1 · ai working \ ││                                                                                     │
│ 3hr  DEMO-104 Rename 'Clients' to '…  WO-3 · ready for ai • ││                                                                                     │
│ 5hr  DEMO-105 Make the invoices faster             triage ? ││                                                                                     │
│ 1d   DEMO-103 Retry webhook deli…  WO-2 · ready for human ? ││                                                                                     │
│ 1d   DEMO-106 Dark mode for the admin panel         to do   ││                                                                                     │
│                                                             ││                                                                                     │
╰─────────────────────────────────────────────────── 6 cards ─╯╰─────────────────────────────────────────────────────────────────────────────────────╯
 j/k move · [/] tab · J/K scroll detail · enter details · o open · s sync · R regroup · , settings ·  [ demo-shop · synced 2m ago · grouping cards… ]
```

A card grouping couldn't take shows the question it asked on the card.

```text
╭ [1]─Project ────────────────────────────────────────────────╮╭ [0]─Card ────────────────────────────────────────────────── Overview · Comments (1) ╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/dem ││  triage  Make the invoices faster  DEMO-105 · updated 5hr ago                       │
╰─────────────────────────────────────────────────────────────╯├─────────────────────────────────────────────────────────────────────────────────────┤
╭ [2]─Jobs ─────────────────────────────── Pending · Finished ╮│ Status      triage                                                                  │
│ --   Grouping                                      queued · ││ Step        none of factory's steps                                                 │
│ 12m  Development · WO-1                                   | ││ Tags         needs more info                                                        │
╰───────────────────────────────────────────────── 2 pending ─╯│ Code        DEMO-105                                                                │
╭ [3]─Works ───────────────────────── Pending · Active · Done ╮│ List        L1                                                                      │
│ 12m  WO-1 CSV export for orders                   2 cards | ││ Updated     12/17/2026, 7:54:40 AM                                                  │
│                                                             ││ Synced      3s ago                                                                  │
│                                                             ││ Link        https://app.clickup.com/t/105                                           │
│                                                             ││ Work        none yet                                                                │
│                                                             ││                                                                                     │
│                                                             ││ Needs info: Which invoice view is slow, and how slow is it now?                     │
╰──────────────────────────────────────────────────── 1 of 3 ─╯│                                                                                     │
╭ [4]─Cards ─────────────────── Unassigned · Needs info · All ╮│ Answer on the card in ClickUp; its next change is grouped again. o opens it.        │
│ 5hr  DEMO-105 Make the invoices faster                    ? ││                                                                                     │
│                                                             ││                                                                                     │
╰──────────────────────────────────────────────────── 1 card ─╯╰─────────────────────────────────────────────────────────────────────────────────────╯
 j/k move · [/] tab · J/K scroll detail · enter details · o open · s sync · R regroup · , settings ·  [ demo-shop · synced 2m ago · grouping cards… ]
```

### Jobs

The tabs are **Pending** (queued, running or waiting for a retry) and **Finished**. A job's detail shows its work, model, runs and cost. Its **Log** and **Prompt** tabs show the last run's output and the prompt Claude was given. `r` retries a failed job.

```text
╭ [1]─Project ────────────────────────────────────────────────╮╭ [0]─Job ─────────────────────────────────────────────────── Overview · Log · Prompt ╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/dem ││  Done  Planning · WO-1  attempt 1 of 2 · made 2hr ago                               │
╰─────────────────────────────────────────────────────────────╯├─────────────────────────────────────────────────────────────────────────────────────┤
╭ [2]─Jobs ─────────────────────────────── Pending · Finished ╮│ Work        WO-1 CSV export for orders                                              │
│ 1hr  Planning · WO-1                                      ✓ ││ Kind        in the daemon                                                           │
│ 2hr  Worktree · WO-1                                      ✓ ││ Model       sonnet                                                                  │
│ 2hr  Move cards · WO-1                                    ✓ ││                                                                                     │
│ 3hr  Grouping                                             ✓ ││ Runs                                                                                │
│                                                             ││   #1 succeeded  1m · $0.120                                                         │
│                                                             ││                                                                                     │
╰────────────────────────────────────────────────── 4 recent ─╯│                                                                                     │
╭ [3]─Works ───────────────────────── Pending · Active · Done ╮│                                                                                     │
│ 12m  WO-1 CSV export for orders                   2 cards / ││                                                                                     │
│                                                             ││                                                                                     │
╰──────────────────────────────────────────────────── 1 of 3 ─╯│                                                                                     │
╭ [4]─Cards ─────────────────── Unassigned · Needs info · All ╮│                                                                                     │
│ 1hr  DEMO-101 Add CSV export to the o…  WO-1 · ai working / ▐│                                                                                     │
│ 2hr  DEMO-102 Export button is hidden…  WO-1 · ai working / ▐│                                                                                     │
│ 3hr  DEMO-104 Rename 'Clients' to '…  WO-3 · ready for ai • ▐│                                                                                     │
│ 5hr  DEMO-105 Make the invoices faster             triage ? ▐│                                                                                     │
│ 1d   DEMO-103 Retry webhook deli…  WO-2 · ready for human ? ││                                                                                     │
╰─────────────────────────────────────────────────── 6 cards ─╯╰─────────────────────────────────────────────────────────────────────────────────────╯
 j/k move · [/] tab · </> detail tab · J/K scroll detail · enter details · o open · s sync · R regro  [ demo-shop · synced 2m ago · grouping cards… ]
```

## Settings

`,` opens the project's settings. The list stays in place, and you edit the selected section in the box below it.

```text
╭ [1]─Project ────────────────────────────────────────────────╮╭ [0]─Job ─────────────────────────────────────────────────── Overview · Log · Prompt ╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/dem ││  Done  Planning · WO-1  attempt 1 of 2 · made 2hr ago                               │
╰─────────────────────────────────────────────────────────────╯├─────────────────────────────────────────────────────────────────────────────────────┤
╭ [2]─Jobs ─────────────────────────────── Pending · Finished ╮│ Work        WO-1 CSV export for orders                                              │
│ 1hr  Planning · WO-1                                      ✓ ││ Kind        in the daemon                                                           │
│ 2hr  Worktree · WO-1                                      ✓ ││ Model       sonnet                                                                  │
│ 2hr  Move cards · WO-1                                    ✓ ││                                                                                     │
│ 3hr  Grouping                                             ✓ ││ Runs                                                                                │
│                                                             ││   #1 succeeded  1m · $0.120                                                         │
│                                      ╭─ Settings · demo-shop ───────────────────────────────────────────────╮                                      │
│                                      │ ▶ ClickUp folder                                                     │                                      │
│                                      │   Statuses                                                           │                                      │
│                                      │   Worktree                                                           │                                      │
│                                      │   Models                                                             │                                      │
│                                      │   Commands                                                           │                                      │
│                                      │   ClickUp token                                                      │                                      │
│                                      │                                    j/k move · enter edit · esc close │                                      │
│                                      ╰──────────────────────────────────────────────────────────────────────╯                                      │
│                                      ╭─ ClickUp folder ─────────────────────────────────────────────────────╮                                      │
│                                      │   Folder            Demo shop                                        │                                      │
╰──────────────────────────────────────│                                                                      │                                      │
╭ [3]─Works ───────────────────────── P│   Enter browses ClickUp for another folder, then its statuses.       │                                      │
│ 12m  WO-1 CSV export for orders      ╰──────────────────────────────────────────────────────────────────────╯                                      │
│                                                             ││                                                                                     │
╰──────────────────────────────────────────────────── 1 of 3 ─╯│                                                                                     │
╭ [4]─Cards ─────────────────── Unassigned · Needs info · All ╮│                                                                                     │
│ 1hr  DEMO-101 Add CSV export to the o…  WO-1 · ai working | ▐│                                                                                     │
│ 2hr  DEMO-102 Export button is hidden…  WO-1 · ai working | ▐│                                                                                     │
│ 3hr  DEMO-104 Rename 'Clients' to '…  WO-3 · ready for ai • ▐│                                                                                     │
│ 5hr  DEMO-105 Make the invoices faster             triage ? ▐│                                                                                     │
│ 1d   DEMO-103 Retry webhook deli…  WO-2 · ready for human ? ││                                                                                     │
╰─────────────────────────────────────────────────── 6 cards ─╯╰─────────────────────────────────────────────────────────────────────────────────────╯
 j/k move · [/] tab · </> detail tab · J/K scroll detail · enter details · o open · s sync · R regro  [ demo-shop · synced 2m ago · grouping cards… ]
```

## Pickers

The ClickUp folder picker and the folder picker are trees, like lazygit's.
- `l` opens an item, `h` closes it or steps out to its parent, `enter` picks, and `/` filters.
- Where you are shows at the top right, and the row count at the bottom right.

**ClickUp:** the workspace, then its spaces, then their folders. Opening a folder lists its lists. With a Nerd Font, each space gets an icon in its ClickUp colour.

```text
                    ╭─ Which ClickUp folder? ──────────────────────────────────────────────────────────── Demo Co › Engineering ─╮
                    │ ▼ Demo Co                                                                                                  │
                    │   ▼ Engineering                                                                                            │
                    │     ▶ Demo shop                                                                                    2 lists │
                    │     ▶ Internal tools                                                                                1 list │
                    │   ▶ Design                                                                                                 │
                    │   ▶ Operations                                                                                             │
                    │                                               j/k move · l/h open/close · enter pick · / filter · esc back │
                    ╰─────────────────────────────────────────────────────────────────────────────────────────────────────2 of 6─╯
```

**Folders:** the folder you're in is the top row, and `h` on it moves up. Repos are tagged with their branch. Files are shown dim. `.` shows dotfiles, `~` goes home, and `t` types a path.

```text
                    ╭─ Repo ─────────────────────────────────────────────────────────────────────────────────── ~/demo-shop/src ─╮
                    │ ▼ ~/demo-shop                                                                                   git · main │
                    │   ▶ docs                                                                                                   │
                    │   ▼ src                                                                                                    │
                    │       export.ts                                                                                            │
                    │       index.ts                                                                                             │
                    │   ▶ tests                                                                                                  │
                    │     package.json                                                                                           │
                    │     README.md                                                                                              │
                    │     tsconfig.json                                                                                          │
                    │                         j/k move · l/h open/close · enter pick · / filter · . dotfiles · ~ home · esc back │
                    ╰─────────────────────────────────────────────────────────────────────────────────────────────────────3 of 9─╯
```

## Snapshots (`<alias> snapshot`)

Every change factory makes on ClickUp is a footprint: a status move, a comment, a tag. A snapshot is a point in that list. factory makes one before each go, and `t` tags one by hand.

```text
╭ [1]─Project ───────────────────────────────────────────────────────────────────────────╮╭ [0]─Footprint ───────────────────────────────────────────╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/demo-shop                      ││ [DEMO-102] Export button is hidden on mobile             │
╰────────────────────────────────────────────────────────────────────────────────────────╯│                                                          │
╭ [2]─Footprints ────────────────────────────────────────────────────────────────────────╮│ Change     status                                        │
│ 2hr  WO-1 [DEMO-102] Export button is hidden on mobile · status re  ◆ clean test run • ││ Status     ready for ai → ai working                     │
│ 2hr  WO-1 [DEMO-101] Add CSV export to the orders page · status ready for ai → ai w… • ││ Work       WO-1 CSV export for orders                    │
│ 3hr  WO-1 [DEMO-101] Add CSV export to the orders page · status triage → ready for … • ││ When       12/17/2026, 10:48:40 AM                       │
│ 5hr  [DEMO-105] Make the invoices faster · tag + s more info        ◆ before go WO-1 • ││ State      in ClickUp                                    │
│ 5hr  [DEMO-105] Make the invoices faster · comment + “[factory] Grouping needs more… • ││ Snapshots  clean test run                                │
│      start: before any footprint                                                     · ││                                                          │
│                                                                                        ││                                                          │
╰───────────────────────────────────────────────────────────────── 5 to undo · 0 undone ─╯╰──────────────────────────────────────────────────────────╯
 j/k move · t tag · r restore · d delete tag · p projects · q quit                                         [ demo-shop · 5 footprints · 2 snapshots ]
```

`r` restores the snapshot on or below the cursor. The preview shows the final diff: several footprints on one card collapse to one request. A card someone changed after factory did is marked `?`.

```text
╭ [1]─Project ───────────────────────────────────────────────────────────────────────────╮╭ [0]─Footprint ───────────────────────────────────────────╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/demo-shop                      ││ [DEMO-101] Add CSV export to the orders page             │
╰────────────────────────────────────────────────────────────────────────────────────────╯│                                                          │
╭ [2]─Footprints ────────────────────────────────────────────────────────────────────────╮│ Change     status                                        │
│ 2hr  WO-1 [DEMO-102] Export button is hidden on mobile · status r…  ◆ clean test run • ││ Status     ready for ai → ai working                     │
│ 2hr  WO-1 [DEMO-101] Add CSV export to the orders page · status ready for ai → ai wo • ││ Work       WO-1 CSV export for orders                    │
│ 3hr  WO-1 [DEMO-101] Add CSV export t╭─ Restore to “before go WO-1” ────────────────────────────────────────╮26, 10:48:40 AM                       │
│ 5hr  [DEMO-105] Make the invoices fas│ 3 footprints → 2 requests  (the final diff)                          │Up                                    │
│ 5hr  [DEMO-105] Make the invoices fas│                                                                      │                                      │
│      start: before any footprint     │ • [DEMO-101] Add CSV export to the orders page  status ai working →  │                                      │
│                                      │ triage                                                               │                                      │
│                                      │ ? [DEMO-102] Export button is hidden on mobile  status ai working →  │                                      │
│                                      │ ready for ai  changed since: now “blocked”                           │                                      │
│                                      │                                                                      │                                      │
│                                      │ 1 changed since factory did; you'll be asked about each.             │                                      │
│                                      │ Only ClickUp changes. Works stay as they are: a card back in triage  │                                      │
│                                      │ stays in its work until you cancel it.                               │                                      │
│                                      │                                                                      │                                      │
│                                      │ ▶ Continue                                                           │                                      │
│                                      │   Back                                                               │                                      │
│                                      │                          j/k move · / filter · enter pick · esc back │                                      │
│                                      ╰──────────────────────────────────────────────────────────────────────╯                                      │
│                                                                                        ││                                                          │
╰───────────────────────────────────────────────────────────────── 5 to undo · 0 undone ─╯╰──────────────────────────────────────────────────────────╯
 j/k move · t tag · r restore · p projects · q quit                                                        [ demo-shop · 5 footprints · 2 snapshots ]
```

For each such card, you're asked whether to overwrite it or keep their change (the default).

```text
╭ [1]─Project ───────────────────────────────────────────────────────────────────────────╮╭ [0]─Footprint ───────────────────────────────────────────╮
│ demo-shop → Demo shop  /private/tmp/claude/shots-QyKsvn/demo-shop                      ││ [DEMO-101] Add CSV export to the orders page             │
╰────────────────────────────────────────────────────────────────────────────────────────╯│                                                          │
╭ [2]─Footprints ────────────────────────────────────────────────────────────────────────╮│ Change     status                                        │
│ 2hr  WO-1 [DEMO-102] Export button is hidden on mobile · status r…  ◆ clean test run • ││ Status     ready for ai → ai working                     │
│ 2hr  O-1 [DEMO-101] Add CSV export to the orders page · status ready for ai → ai wor • ││ Work       WO-1 CSV export for orders                    │
│ 3hr  WO-1 [DEMO-101] Add CSV export to the orders page · status triage → ready for … • ││ When       12/17/2026, 10:48:40 AM                       │
│ 5hr  [DEMO-105] Make the invoices faster · tag + s more info        ◆ before go WO-1 • ││ State      in ClickUp                                    │
│ 5hr  [DEMO-105] Make the invoices fas╭─ Someone changed this since ─────────────────────────────────────────╮                                      │
│      start: before any footprint     │ [DEMO-102] Export button is hidden on mobile                         │                                      │
│                                      │                                                                      │                                      │
│                                      │ factory left  “ai working”                                           │                                      │
│                                      │ it's now      “blocked”                                              │                                      │
│                                      │                                                                      │                                      │
│                                      │ Overwrite sets it to “ready for ai”.                                 │                                      │
│                                      │                                                                      │                                      │
│                                      │   Overwrite                                                          │                                      │
│                                      │ ▶ Keep theirs                                                        │                                      │
│                                      │                          j/k move · / filter · enter pick · esc back │                                      │
│                                      ╰──────────────────────────────────────────────────────────────────────╯                                      │
│                                                                                        ││                                                          │
╰───────────────────────────────────────────────────────────────── 5 to undo · 0 undone ─╯╰──────────────────────────────────────────────────────────╯
 j/k move · t tag · r restore · p projects · q quit                                                        [ demo-shop · 5 footprints · 2 snapshots ]
```

A restore changes ClickUp only. Works, branches, PRs and worktrees stay as they are.

## Not in this build yet

- Revisions when a card changes after its work started (the work is only flagged "changed")
- The Assessment and Review stages
- Marking cards "complete" when the PR merges
- Removing a finished work's worktree and branch
- Running in the main checkout when worktrees are off
- Docker (M8) and the GUI
