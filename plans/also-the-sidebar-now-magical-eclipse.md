# Keyboard settings screen

## Context

Every key in the TUI is hard-coded, in each screen's `switch` and in the popups, and the hints in the bars are typed out by hand. The user wants to see and change them: a **Keyboard** screen below Status in the sidebar, with a table of actions and a search that works like the folder picker's.

Decided with the user:
- **Scope:** keys on the screens **and** in popups, pickers and search.
- **Several keys per action**, recorded as VS Code does: a dialog shows the keys as you press them.
- **A key that's already used:** ask to swap.

## 1. The key map

New `packages/tui-kit/src/keymap.ts`, with one live `keymap` (like `theme`), since popups in the kit need it too.

- **Action:** `{ id, name, place, keys }`, e.g. `{ id: "factory.sync", name: "Sync now", place: "Factory", keys: ["s"] }`. All of them in one list, `packages/tui-kit/src/actions.ts`, with today's keys as defaults.
- **A key** is written `s`, `G`, `ctrl+p`, `left`, or two presses such as `g g`. `strokeOf(KeyEvent)` gives one spelling whichever way the terminal sends it.
- **Places:** Everywhere (search, sidebar, quit), Moving (down, up, top, bottom, five rows; shared by every list), Factory, Snapshots, Logs, Status, Keyboard, Popups, Pickers, Search, Typing.
- **What's active together** is a fixed list, e.g. Factory = `Factory + Moving + Everywhere`, a picker = `Pickers + Moving`. Two actions clash only when their places are active together, so `r` can be Restore on Snapshots and Retry on Factory.
- **`keymap.press(where, key)`** returns an action id, "waiting" (first of two presses) or null. When `g` and `g g` both exist, it waits 400 ms, then runs `g`. This replaces `Jumps` and the main screen's own `g` timer.
- **`keymap.hint(id)`** gives an action's first key, for bars and texts.

**Always work, and can't be changed:** `enter`, `esc`, the arrow keys, `tab`, `ctrl+c`, and plain letters while typing. Typing actions (`ctrl+n/p`, `ctrl+w`) refuse a plain letter.

### Saving

- In `~/.config/factory/config.json` under `keys`, only what differs from the defaults: `{ "keys": { "factory.sync": ["S", "ctrl+r"] } }`.
- Uses `readConfigFile` / `writeConfigFile` in `packages/core/src/config.ts`, which keep the file's other values. Unknown actions and unreadable keys are ignored, so a bad edit can't stop the TUI from starting.
- Changes apply at once, without a restart.

## 2. The Keyboard screen

New `packages/tui/src/keyboard-screen.ts`, fifth in `SCREENS` (`shell.ts`), with a keyboard icon. Search finds it too, because it lists the screens.

```
╭ [1]─Keyboard ───────────────────────────────────────╮
│ /sync▏                                              │
│ Action               Where         Keys             │
│ Sync now             Factory       s  ctrl+r      • │
│ Move down            Moving        j                │
╰──────────────────────────────────────── 2 of 61 ────╯
 enter change · a add · d remove · r reset · / search
```

- `RowList` gets an optional `cells` on a row, so the table keeps its cursor, scrolling and border thumb. `•` marks a changed row.
- **Search, as in the folder picker** (`Modals.tree`):
  - `/` opens it. Every word must be in the action, the place or the keys; matches are marked.
  - While typing, `ctrl+n/p` move and `enter` changes the row under the cursor.
  - `esc` goes back to the list and **keeps the filter**, so `j/k` move in what's found. `/` edits it again.
  - `esc` in the list clears it.

| Key | Does |
|---|---|
| `enter` | change the key (asks which one when there are several) |
| `a` | add another key |
| `d` | remove a key (asks which one when there are several) |
| `r` | back to the default |
| `R` | all back to the defaults, after a confirmation |

These are in the table too. The last key of "Open the sidebar" and "Quit" can't be removed, so you can't lock yourself out.

### The recording dialog

New `Modals.record()`:

```
╭─ Sync now ──────────────────────────────────╮
│ Press the key you want, then enter.         │
│                                             │
│   (ctrl+k) (s)                              │
│   used by Settings · Factory                │
│                    enter save · esc cancel  │
╰─────────────────────────────────────────────╯
```

- Shows each press as a pill, up to two. A third starts over, as in VS Code.
- Says straight away when the key is taken, and by what.
- It shows what the terminal really sent. A key that never arrives (taken by macOS, Ghostty or tmux) shows nothing, so you find out before saving.
- Asks the terminal for modifyOtherKeys mode 2 again. Without it tmux sends `ctrl+shift+n` as `ctrl+n`, and `ctrl+3` as `esc`. An earlier probe confirmed mode 2 fixes this.

### When the key is taken

- **Changing a key:** an amber question, "`s` is Sync now's. Swap them?" The other action gets the key you're replacing. If that would cause a new clash, it says which and changes nothing.
- **Adding a key:** there's no old key to give back, so it offers to move it, and only when the other action has another key left.

## 3. Moving the code onto the key map

- **Screens** (`screen.ts`, `snapshots.ts`, `logs-screen.ts`, `status-screen.ts`, `shell.ts`): each `switch` on a key becomes a `switch` on an action id. Behaviour stays the same.
- **Popups** (`modals.ts`: `pick`, `pickMany`, `tree`, `browse`, `palette`, `text`): the same.
- **Hints:** the bars, popup key lines, panel numbers (`[1]─Project`) and sentences such as "R regroups" use `keymap.hint()`, and redraw when a key changes.

Done in this order, with the tests passing after each step: key map, screens, popups, then the new screen. The existing tests check that the default keys still do the same things.

Not included: the keys of the attached tmux session (`packages/agent/tmux.conf`), and searching the table by pressing a key.

## 4. Tests and docs

- `keymap.test.ts`: spelling, two presses and the wait, which places clash, swap, bad saved values.
- `modals` test: the recording dialog.
- `keyboard-screen.test.ts`: filter kept after `esc`, then cleared; change, add, remove, reset; swap.
- `config.test.ts`: saving `keys` leaves the other values alone.
- One test that every action is used in code and that the defaults have no clash.
- `docs/tui-theme.md` (Keyboard section, Keys table, the screens list) and `docs/FEATURES.md`.

## Verification

1. `bun run typecheck` and `bun test`.
2. Text frames from `packages/tui/scratch/shots.ts`: the table, a filtered table, the dialog, the swap question.
3. Through the cards queue, in a private tmux server with a temporary `FACTORY_CONFIG_DIR` (so the real config isn't touched): change a key with the dialog, use it on another screen, restart and check it's still there. Record `ctrl+shift+n` and `ctrl+3`.
4. The user tries it in Ghostty.

Nothing is committed unless asked.
