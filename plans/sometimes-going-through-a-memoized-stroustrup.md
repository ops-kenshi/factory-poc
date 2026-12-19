# Back and forward through what you looked at (ctrl+i / ctrl+o)

## Context

Following a reference (a work's card, a job's work) or a search result takes you somewhere else, and there's no way back to
where you were except finding it again by hand. Browsers solve this with back/forward. The TUI gets the same: two stacks,
kept in memory by the TUI process only (closing it forgets them; the daemon never sees them).

Decided with you:
- **One history for the whole TUI**, across screens: going back can switch you to the screen you came from.
- **A step is a jump or a selection**: following a reference, opening a search result, switching screens, focusing a
  panel, and settling on a card, work, job, footprint or knowledge entry in a list.
- **ctrl+i goes back, ctrl+o goes forward** (redo / go in again). Note this is the reverse of vim's ctrl+o/ctrl+i; both
  keys can be swapped on the Keyboard screen.

Checked: in your tmux (`extended-keys on`, `csi-u`), with the `modifyOtherKeys 2` the TUI already asks for (`askFullKeys`),
OpenTUI parses `ctrl+i` as `{name: "i", ctrl}`, not `tab`, and `ctrl+o` likewise. In a terminal without extended keys
`ctrl+i` arrives as tab and keeps tab's job; only back would be missing there (rebindable).

## Approach

### A place, and when it's a new step

A **place** is `{ screen, key, state }`:
- `key` says *what you're looking at*: `factory|<project>|card:<id>` (or `work:`, `job:`, or a panel with nothing
  selected), `snapshots|<project>|footprint:<id>`, `knowledge|<project>|entry:<id>`, `logs`, `status`, `keyboard`.
- `state` is everything needed to put it back: focus, each list's tab, the detail tab, the References cursor, the
  detail's scroll.

Recording (in the shell, `packages/tui/src/history.ts`, a small pure class plus the shell's wiring):
- After anything that can change the place, the screen calls `ctx.moved(immediate?)`.
- Same `key` as the current entry: the current entry's `state` is **updated in place** (so going back returns to the tab,
  focus and References cursor you last had there). No new step.
- Different `key`: a new step. Jumps (`immediate`: enter on a reference, a search result, a screen switch, a panel key)
  commit at once. Selections commit once the cursor **rests 500 ms**, so `j j j` through a list is one step, not ten.
- Committing: `back.push(current)`, `current = new place`, `forward = []` (as in a browser). Each stack is capped at 200.
- ctrl+i: commit anything pending first; then `forward.push(current)`, `current = back.pop()`, restore it. ctrl+o is the
  mirror. Restoring sets a flag so the moves it causes aren't recorded. With nothing to go to, the screen's bar says
  `nothing to go back to` / `nothing to go forward to`.

### Screens

The `Screen` type in `packages/tui/src/shell.ts` gets two optional members:
- `place(): { key: string; state: unknown } | null`
- `restore(state: unknown): Promise<void>`

`ScreenContext` gets `moved(immediate?: boolean)`.

- **Factory** (`packages/tui/src/screen.ts`):
  - `state`: project id, focus, `detailOf`, the selected card/work/job ids, `cardsP`/`worksP`/`jobsP` tabs, the detail
    tab, `detailScroll`, `refAt`/`refsOf`.
  - `restore`: switch project if it differs (`useProject`), then reuse the existing `open(target)` path (it already puts
    a card, work or job on a tab that has it, reloading when unknown), then set focus, the detail tab, scroll and
    References cursor. A card or work that's gone: as close as possible, and the bar says `that card is gone`, like
    `open` does now.
  - `moved` is called from `setFocus`, the three `onMove`s (cards, works, jobs: rest), `goRef` and `open` (immediate),
    `panelTab`/`detailTab` (state only, same key).
- **Snapshots** (`snapshots.ts`) and **Knowledge** (`knowledge-screen.ts`): `place`/`restore` from their focus, the tab
  (Knowledge) and the selected row; their `onMove` calls `moved()`, their `open` calls `moved(true)`. Restore reuses
  their `open` (Knowledge's already picks the right tab).
- **Logs, Status, Keyboard**: no `place`; the shell records just the screen.
- **Shell**: `go(i)` (sidebar and search switching screens) records a step immediately; `act` handles `app.back` and
  `app.forward`, switching screens when the place is on another one and then calling its `restore`.

### Keys

- Two rows in `packages/tui-kit/src/actions.ts`, place `Everywhere`: `app.back` "Back to where you were" `ctrl+i`,
  `app.forward` "Forward again" `ctrl+o`. Neither clashes: search's `ctrl+o` (open in the browser) is in the `search`
  mode, which doesn't include `Everywhere`. The existing clash test checks this.
- They show in `?` (from `ACTIONS`) and the Keyboard screen automatically. The main screen's bar gets `^i/^o back/forward`
  while there's somewhere to go.
- Not while a popup, the sidebar or a text field has the keys (as the other `Everywhere` keys).

### Docs

`docs/tui-theme.md`: a short "History" section (what's a step, the 500 ms rest, the stacks, per TUI process), and the two
keys in the Keys table.

## Critical files

- `packages/tui/src/history.ts` (new): the stacks and the step rules, no OpenTUI.
- `packages/tui/src/shell.ts`: owns the history; `moved`, back/forward, screen switches.
- `packages/tui/src/screen.ts`: Factory's `place`/`restore`, `moved` calls.
- `packages/tui/src/snapshots.ts`, `packages/tui/src/knowledge-screen.ts`: theirs.
- `packages/tui-kit/src/actions.ts`: the two actions.
- `docs/tui-theme.md`.

Reused: `open()` in each screen (puts a found item on the right tab), `RowList.select`, `Panel.setTab`, `useProject`.

## Verification

- `history.test.ts`: visit / back / forward / a new step clears forward / same key updates in place / cap / nothing to
  go to.
- A shell-level screen test (like `references.test.ts`, test renderer and `mockInput`): on a work, enter on a card
  reference, `ctrl+i` back to the work with the References cursor where it was, `ctrl+o` forward to the card; `j j j`
  quickly in Cards is one step after it rests; going back across a screen switch (Factory → Knowledge → back) lands on
  Factory as it was; the raw `ESC[105;5u` sequence reaches `app.back` while a plain tab still toggles the detail.
- `bun test` (all) and `tsc` for `tui` and `tui-kit`.
- By hand in your tmux: open a work, follow a card reference, ctrl+i, ctrl+o.
