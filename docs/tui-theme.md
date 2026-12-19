# TUI theme

How factory's terminal screens should look: the main screen, onboarding, settings and every popup. Copied from portal's `docs/tui-theme.md` (same kit, same stack) and trimmed to what applies here.

The source is cards' theming guide, `~/.local/lib/cards/theming.md`, which is modelled on **lazygit**. Lazygit's look is the target unless a rule here says otherwise. Cards is built on Textual (Python) and factory on OpenTUI, so this doc keeps cards' rules and says how each one maps to OpenTUI. Where cards' guide goes into more detail than this doc, cards' guide wins.

## Principles

- **Panels, not chrome.** Everything lives in bordered panels. A panel's border carries its title, its tabs and its scrollbar, and nothing else takes a row or a column for them.
- **Colour means state, never decoration.** Green is focus or success, amber is "needs you", red is failure. Everything else is the plain foreground, or dimmed.
- **Quiet highlights.** A cursor or selection must leave what's under it readable in its own colours. No solid accent blocks.
- **One palette.** Every colour comes from `theme` in `packages/tui-kit`, never a hex value inline in a screen. OpenTUI has no theme variables like Textual's `$success`, so that module stands in for them. It still has to look right on both a dark and a light terminal background.
- **Untrusted text is plain text.** Machine output, Claude's text, file paths and titles from a client are never parsed for styling or escape codes.

## Palette

These state colours are taken from cards:

| Name | Use | Colour |
|---|---|---|
| focus / success | focused border, success marks | green, `#4ebf71` |
| needs you | waiting for an approval or an answer | amber, `#ffb000` |
| failure | errors, failed marks | red, `#e5534b` |
| blocked | blocked, can't run | dim red, `#9e4a4a` |
| running | running pill | blue, `#3b82f6` |
| pending | not run yet | orange, `#ff8c00` |
| deleted / gone | removed, offline | grey, `#6b6b6b` |
| border at rest | unfocused panels | the foreground, dimmed |
| toggle on | badge background | lime, `#a3e635`, bold black text |
| search match | matched text | bold black on yellow |
| chart parts | a split bar's parts, told apart by hue | `theme.series`: blue, gold, purple, cyan, pink, green, orange, grey |

The quiet cursor is the foreground at **14%** on a focused list and **6%** on an unfocused one.

**How the shades follow the terminal:**
- **Text** is drawn in the terminal's own default foreground (`RGBA.defaultForeground()`), so it follows the terminal's theme.
- **Shades** (dim text, borders at rest, the quiet cursor) are mixed from the terminal's real colours. `initTheme(renderer)` asks the terminal for them once at startup (`renderer.getPalette()`). If the terminal doesn't answer, it falls back to its light/dark mode, then to a dark guess.
- **Not translucent colours.** These are mixed, not drawn with alpha. Verified with OpenTUI 0.9.15's test renderer: a translucent background is blended against black, not against the terminal's background, so a 14% white always came out as `#242424`, even on a light terminal.
- *To verify:* whether the Windows console answers the colour query. Without an answer, the client uses the dark guess.

## Layout

- **A screen is a row of panels.** A left column of stacked sections (the server's Machines and Sessions) and a right detail panel (the selected session's output).
- **The focused section grows.** Stacked sections share the height 1:1. The focused one takes 3, so moving focus flips the ratio (`flexGrow` in OpenTUI).
- **A bar at the bottom**, one plain row with no background of its own:
  - **left:** the keys for whatever is focused, dimmed;
  - **right:** state: each toggle as a badge, then the active filter in brackets (`[ machine-01 ]`);
  - **right-most, on every screen:** Claude's usage limits as the Claude Code status line has them, `[29% 3hrs 2mins] 18% 5 days 21hrs`: the 5-hour window in dim brackets, then the weekly one, each how much is used, then dim the time until it resets. The share is green, blue, yellow, orange or red by fifths (0-19% green … 80%+ red). They're what the factory's newest run that reported them saw (Claude's `rate_limit_event`, served as `/usage`), asked every minute; past a reset a window says dim `reset` until a run sees it again. Nothing when no run has.
- **Toggle badges** have no ON/off word. Off is the plain dimmed name with no background. On is bold black on lime. "Wanted but not in effect yet" is bold black on amber, so it never passes for on.
- **An error that blocks the screen** goes first in the bar, in bold red (`daemon not connected: …`).
- **What needs you** is the one row above the panels, on every screen, and only while there's something (`shell.ts`, from `GET /needs-you` every 5 s): bold amber `▲ 2 things need you`, the first one in amber, dim `+1 more`, then the key dim (`! go there`). It's the one exception to "panels, not chrome": a work that can't go on without you mustn't wait for you to look.

## Sidebar

The TUI's screens, in order: Factory, Snapshots, Knowledge, Logs, Status, Keyboard. `ctrl+s` opens it, `j/k` switch (`tui-kit` `sidebar.ts`, `tui` `shell.ts`).

```
 F  ╭ [1]─Project ────        ╭─────────────╮ ─────
    │ demo-shop               │ F Factory   │shop
 S  ╰─────────────────        │             │──────
                              │ S Snapshots │
```

- **Collapsed:** 4 columns at the left, no border: a space (or the pill's end), the icon, a space, and a space (or the pill's other end). The terminal draws a Nerd Font icon about 1.5 cells wide, but only before a plain space: with anything else after it, it shrinks. Pick wide icons, as a narrow one leaves more room on its right. Without a Nerd Font, the name's first letter stands in.
- **Expanded:** while it has the keys, the same items with their names, in a box with the popups' green border. It's as wide as its longest item and lies over the screen, so nothing under it moves.
- **Keys:** `ctrl+s` opens it. `j/k` move, and the screen switches as you do. `ctrl+s`, `enter` or `esc` close it, staying on that screen. The screen gets no keys while it's open.
- **The screen you're on** is a pill, as in detail headers: bold black on lime, the toggle-on colour, between the half-circles. The open sidebar's pill is as wide as the box. Without a Nerd Font its ends are square.
- **While a popup is open** `ctrl+s` does nothing, like the other screen keys.
- **Screens are kept** once opened: hidden, as you left them. They share the project you're on.
- **Logs** is the daemon's log file, followed until you scroll up. **Status** is what `<alias> status` prints, refreshed every 3 s.

## History

`ctrl+i` goes back to where you were and `ctrl+o` forward again, like a browser's back and forward (`tui` `history.ts`, kept by `shell.ts`). One history for the whole TUI, across screens, in memory: closing the TUI forgets it, and the daemon never sees it.

- **A step** is a jump or a selection. A jump is one at once: enter on a reference, a search result, a panel key, a list's tab in Knowledge, a screen from search. A selection (a card, work, job, footprint or entry in a list, a screen in the sidebar) is one once the cursor rests 500 ms, so `j j j` through a list is one step.
- **The same thing looked at another way** (the detail focused, another detail tab, the References cursor, the scroll) isn't a step: it's kept with the place, so back returns to it as you left it.
- **Back** puts it back: the screen, the project, each panel's tab and row, the focus, the detail's tab, scroll and References cursor. One that's gone since says so in the bar.
- **Two stacks**, 200 deep: back pushes where you are onto forward; a new step clears forward. With nowhere to go the bar says `nothing to go back to` / `forward to`. The main screen's bar shows `ctrl+i/o back/forward` while there is somewhere.
- **`ctrl+i` isn't `tab`** only in a terminal that sends modified keys as they are (`full-keys.ts`; tmux with `extended-keys`, Ghostty, Kitty). Elsewhere it arrives as `tab` and does what tab does; rebind back on the Keyboard screen.

## Search

`ctrl+p` opens the command palette from any screen (`Modals.palette` in `tui-kit`, `tui` `palette.ts`), after ClickUp's:

```
╭─ Search ──────────────────────────────────────────╮
│ › mobile▏                                         │
├─▄▄▄▄▄─────────────────────────────────────────────┤
│  All  Cards  Works  Jobs  Projects  Screens  …    │
├─▀▀▀▀▀─────────────────────────────────────────────┤
│  DEMO-102 Export button is hidden…  card · …  2hr │
╰───────────────────────────────────────── 1 of 5 ──╯
╭─ DEMO-102 Export button is hidden on mobile ──────╮
│ …it should work on mobile and desktop             │
╰───────────────────────────────────────────────────╯
```

- **What's in it:** the current project's cards, works, jobs, snapshots and knowledge, the projects, the screens, and the commands (sync, regroup, new snapshot, settings, add a project, quit, and go / attach / retry / cancel for the works those keys act on).
- **Filters** are a row under the search box, between two lines joined to the border. The active one is bold black on the border's green, and half blocks (`▄` above, `▀` below) take it up to both lines, so it's one piece with the border.
- **Keys:** the search box always has them. `ctrl+n/p` (or `↓`/`↑`) move in the results, `←`/`→` (or `shift+tab` / `tab`) switch the filter, `ctrl+d/u` scroll the box below, `enter` opens or runs, `ctrl+o` opens the card or the work's PR in the browser, `ctrl+w` deletes a word, `esc` closes.
- **Matching** is fuzzy on titles, as fzf's (`fuzzy.ts`): letters in order, with runs and word starts scoring higher. Descriptions and summaries match whole pieces only, after every title. Matches are bold black on yellow.
- **Nothing typed:** the two latest cards, works and jobs, then the screens, projects and commands.
- **The box below** has the result's whole description, starting at the first match. Both boxes have the scroll thumb on their right border when there's more, and keep their height while you type; on a terminal under 22 rows the lower one goes.
- **Not while a popup or the sidebar is open**, like the other screen keys.

## Borders

- Rounded borders (`borderStyle: "rounded"`). Dim foreground at rest, green while focused (`focusedBorderColor`).
- **State overrides focus.** An amber heavy border (`borderStyle: "heavy"`) while something waits for an answer, such as a client's approval box.
- **Widgets inside a bordered panel have no border of their own.** The panel shows focus, not the widget.
- **A sidebar inside a panel** (a work's Phases) is split off by a line the panel draws (`Panel.divider`), joined to the rule above it (`┬`) and the bottom border (`┴`), in the border's colour. Its selected row is black and bold on the border's colour, from the left border to the line, with `▐` and `▌` drawn into both so the block merges with them, as the search's active filter merges with its two lines. When the part beside it takes the focus (`Panel.region`, a phase's log), that part is outlined in green, joined into the line, the rule and the borders, and the rest of the panel's border goes dim green (`theme.focusDim`).

### Titles and tabs on the border

```
╭ [1]─Sessions ──────────────── Running · All ╮
```

- **Name:** bold, on the left of the top border. When a key jumps to the panel, the name starts with that key, `[1]─Sessions`, with the `─` in the border's colour. The detail panel is `0`, the others count from `1`.
- **Factory's main screen:** `[1]─Project` is a one-row panel at the top of the left column, like lazygit's Status panel: the project, `→` its ClickUp folder, and its repo dim. It doesn't grow when focused, and `enter` opens the project list. Below it are `[2]─Jobs`, `[3]─Works` and `[4]─Cards`; the detail is `[0]`.
- **A list's filter (Jobs, Works, Cards):** `/` filters the focused list, apart from `ctrl+p`'s search, which goes anywhere. What's typed goes after the panel's name in green, `Jobs /test`, bold with a `▏` while it's typed in; every word must match the row (its code, title, status or result), in any order and any case, and matches are marked as in "Search". While typing, `ctrl+n/p` (or `↓`/`↑`) move, `ctrl+w` deletes a word, `enter` keeps the filter and `esc` clears it. Kept, it stays while you're in other panels; `esc` clears it only in the list that has it. The footer says `shown of total`; with none left, `Nothing matches /term.`. Going to a row the filter hides (a reference, a search result) clears it.
- **Works (`[3]`):** `Pending` is lowest number first, as that's the order to do them in. `Active` and `Done` are newest first.
- **Jobs (`[2]`):** two tabs, `Pending` (the default: queued, running, waiting to retry) and `Finished` (succeeded, failed, cancelled), switched with `[`/`]` while it's focused. While it isn't focused it's as tall as its tab's list (up to 4 rows), or one dim `Nothing pending.` / `No finished jobs yet.` row; focused, it grows. The footer counts the tab's jobs (`3 pending`, `12 recent`). A row is the job (`Grouping · 9 cards`, `Planning · WO-3`), its mark (spinner, `✓`, red `✗`, amber `?` for a retry), and a dim result where there's one (`0 works · 7 need info · 2 ignored`). Its detail has Overview (the result, Claude session or in the daemon, its cost against its work's budget as "Split bars" says, the runs with time, cost and tmux session), Log (the last run's output) and, for a Claude job, Prompt (what its last run was given: the prompt, then the system prompt under a rule); moving to another job keeps the tab where it has it; `a` attaches to the session while tmux still has it, `g` retries a failed job.
- **Card Overview**, as cards' Details: the header is the status pill, the code and name bold (`DEMO-1 · Export button…`), then dim its priority, list and assignees, with its link dim on the line under it. Then its fields, a name (dim) and its value a row: `Step`, `Work`, `Tags`, `Budget`, `Start` and `Due` when set, its custom fields that are set, `Updated`. Then, a rule joined to the border between each: its description, its subtasks (`Subtasks 1/3`, a dim `•` row each with its status dim at the right, dim once done) and its checklists (`☑`/`☐`). The description, subtasks, checklists and custom fields aren't in a synced card: the daemon reads them from ClickUp when the cursor rests on the card (`GET /projects/:id/cards/:card/detail`), with its comments, and again when it changes. `Loading the description…` until then; red `Details unavailable: …` when it can't be read.
- **Descriptions** are ClickUp's Markdown, drawn as comments are (`tui-kit` `markdown.ts`, parsed by `Bun.markdown`): headers bold, bold, italic, strike, links underlined, inline code and code blocks dim, list items after a dim `•`, `1.`, `☑` or `☐` (nested two cells in), quotes after a dim `│`, tables in columns with the header bold over a dim rule. A wrapped list item or quote starts its next rows under its text (`wrapSegs`' `cont`). An image in it is drawn as a comment's picture.
- **Blockers** (a work's, a job's and a card's Overview): the works it builds on, above References and in the same style and cursor: a dim `Blockers` line, then a `work` row each with how it stands as the label (`waiting`, `in review`, `merged`) and the waiting mark while it isn't delivered. A job shows its work's, a card its work's (a card's has no References under them).
- **References** (a work's and a job's Overview): a dim `References` line, then a row each, like a list's: what it is dim (`card`, `work`, `job`, `PR`), its title, a dim label (a card's part of the work or its status, a job's result or state) and its mark on the right. A work's are its cards, its PR, then its jobs, newest first: each job by its phase as a pill in its stage's colour in the cost bar, every pill as wide as the widest with its label centred ("Split bars"; grey for one that isn't Claude's, such as Move cards or Worktree), then dim when it was made; a job's are its work and the work's cards, or for one without a work (grouping, needs-info) the cards it was given. While the detail is focused `j/k` move from one to the next (the list jumps too), scrolling only as far as it takes to show it, and `enter` goes to it: the card, work or job selected in its panel (on a tab that has it), a PR in the browser. `o` opens the one under the cursor in the browser. The cursor row has the quiet background across the panel, fainter while the detail isn't focused; a pill keeps its own. Where there are none, `j/k` scroll the detail.
- **Card tags:** a `Tags` row in the card's Overview, each tag a pill: amber for the needs-info tag (it waits on someone), grey for the others; dim `none` when there are none. ClickUp's own tag colours aren't used (colours come from the theme).
- **Card comments:** the card detail's second tab is `Comments`, `Comments (n)` once the card has any. They're read when the cursor rests on a card (and again when the tab is opened), newest first, like cards' thread: the author bold cyan on the left, the date and how long ago dim on the right, the text under it, a rule between two joined to the panel's border like the header's (`├───┤`, `Panel.textRules`) with no blank rows around it, `end of thread` at the end. Its text keeps the formatting it has in ClickUp (the daemon reads the comment's rich text): bold, italic, strike, links underlined, inline code and code blocks dim, list items with a dim `•`, `1.`, `☑` or `☐` (indented by level), headers bold, quotes after a dim `│`. Factory's own comments are posted with that formatting (its `[factory]` mark and what to do bold, the questions a list), so they read the same in ClickUp. `J/K` scroll it (and `j/k` in the panel).
- **Comment pictures** (`tui-kit` `image.ts`, as cards does them): under a comment's text, each image is a dim `[image]` line with its name, then the picture **centred**. Where the terminal does Kitty graphics (Ghostty, Kitty; inside tmux, the terminal tmux's client is), it's drawn as cards and yazi draw them: **Kitty Unicode placeholders** (`tui-kit` `kitty.ts`). The image is sent once (through tmux's passthrough, switched on for the pane) with a virtual placement, and its rows are written as placeholder text, so it scrolls, sits under popups and goes with its pane like any text. Elsewhere OpenTUI draws it over blank rows (Sixel, else coloured half cells). `FACTORY_IMAGES=kitty` or `=opentui` overrides the choice. Its size follows cards' `_fit` (`fitImage`): its own pixels in cells, no wider than the text, no taller than the panel less the comment's name line and the `[image]` line, and no narrower than a quarter of the width (12 columns at least), scaled as a whole. It's cut to the rows in view as the panel scrolls. `loading…` while it downloads (through the daemon); dim `couldn't show it: …` when it can't be read; the name only when the card has no copy that downloads.
- **Tabs:** on the right, separated by ` · `. The active tab is bold and the rest dim. `[` / `]` step through the focused panel's tabs.
- **OpenTUI:** a `BoxRenderable` has one plain-string `title`, so the kit doesn't use it. `Panel` paints the name and the tabs onto the top edge in the box's `renderAfter` hook, with `buffer.drawText`, which takes colours and bold per run. Verified in the test renderer. A space drawn with no background keeps the `─` under it, so the kit draws spaces on the terminal's default background.

### Scrollbars are the right border

```
│
▐   ← what's in view
▐
│
```

- **No scrollbar takes a column.** The stretch of the right border beside what's in view is drawn as `▐`.
- **Thumb colour:** the border's own colour when the panel has focus. When it doesn't, a dim green, so you can see a panel scrolls before you get there.
- **Only drawn when the content overflows.** Sized and placed in proportion to what's in view, at least one row tall.
- **Sideways scrolling** gets the same treatment on the bottom border, as heavy `━`.
- **OpenTUI:** the kit's `OutputLog` hides the ScrollBox's own bars (`verticalScrollbarOptions: { visible: false }`). Its content then takes the full width, and the mouse wheel still scrolls it (verified in the test renderer). `Panel.scrollsWith()` draws the thumb on the border from `scrollTop`, `scrollHeight` and the viewport's height.

### Separators join the border

- **A line across a panel joins the border at both ends**, with `├` / `┤`. For a heavy border that's `┣` / `┫`.
- **It's drawn in the border's current colour.**

## Lists

- **One row per item:** a fixed-width time column, the title, a dim label when the mark isn't enough, and a one-character mark on the right edge.

  ```
  59s  machine-01 · fix the build                 /
  --   machine-02 · list the logs                 •
  ```

- **Highlighted row:** the quiet cursor (above), in the plain foreground, never bold. The kit's `RowList` paints its rows itself, because OpenTUI's `SelectRenderable` has no columns and draws its own `▶` indicator.
- **Long titles** are cut with `…`. The highlighted row of the focused list scrolls its title sideways instead: one cell every 0.15 s, pausing 8 steps at each end.
- **Keep the cursor on its item while the list updates.** Rebuild the list only when its order or membership changes, and restore the highlight by id.

### Time column

| Shows | When | Style |
|---|---|---|
| `59s` / `3m` / `2hr` / `1d` | running, as time elapsed | green under 1 min, yellow under 10 min, red after that |
| same units | finished, as time it took | dim |
| `--` | not run yet | orange; dim when blocked |

### Marks

| Mark | Meaning | Style |
|---|---|---|
| `\|` `/` `-` `\`, turning | running | cyan |
| `?` | waiting for an answer, such as an approval | bold amber |
| `✓` | succeeded | bold green |
| `✗` | failed | bold red |
| `⊘` | blocked, or denied | dim red |
| `–` | deleted, gone, expired | dim |
| `•` / `·` | pending: approved / not yet | cyan / dim |

For works: `pending` is `·` with an orange `--` time cell, `active` is the spinner, `waiting` is `?`, `delivered` is `✓`, `cancelled` is `–`. A failed job is `✗`.

## Split bars

Money is drawn like GitHub's languages bar (`tui-kit` `meter.ts`, `tui` `costs.ts`): one row of `━` as wide as the text, cut into parts as wide as their share, each in its own colour from `theme.series` (the one place colour isn't a state), then a legend packed into rows: `● name $amount share`, the dot in the part's colour, the name bold, the rest dim.

```
Budget      $9 · from 2 of its 3 cards
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
● MER-1 $3 33%  ● MER-2 $6 67%  ● MER-3 no budget

Cost        $4.50 · 50% of the budget
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
● Planning $1.50 33%  ● Development $3 67%  ● Left $4.50
Tokens      1k in · 2.5k out · 200k cache read
```

- **A part above 0 gets a cell** however small; the cells add up to the width by largest remainder.
- **Against a budget**, the bar stands for the budget: the parts take their share of it and what's left is a faint track (`theme.quiet`), `Left` in the legend without a share. Over budget there's no track, and the total is red.
- **A work's budget** is what its cards say, added up (a `budget: 5 USD` line in the description or a custom field named Budget; it follows its cards as they sync), split by card when it has more than one. A card that says none is in the legend only, dim: `● MER-3 no budget`. None at all: a dim `none` with how to add one.
- **A work's cost** is split by stage (two Planning jobs are one part), in the stages' order, each stage always in the same colour; the shares are of the cost. `Cost` says how much of the budget that is: amber from 80%, red past 100%.
- **A job's cost** (any job of Claude's, finished or not) is against its work's budget: `This job` in its stage's colour, `Rest of WO-n` dim, `Left` the track; the shares are of the budget. A job without a work has its `Cost` and `Tokens` rows only.
- **`Tokens`** under each: the runs' tokens by kind (in, out, cache read, cache write). A run's cost and tokens come when it ends; until then `Cost` says so.

## Detail headers

The top of a detail panel says what's selected, like lazygit's PR header:

```
 Running  machine-01 · fix the build  started 14:02 · 3 commands
├────────────────────────────────────────────────────────────────┤
```

- **The line:** a state pill, then the title in bold, then dim metadata joined by ` · `.
- **The pill:** the label in bold black on the state's colour, between the Nerd Font half-circles `` and ``, coloured as the fill.
- **Pill colours:** Pending `#ff8c00`, Running `#3b82f6`, Waiting `#ffb000`, Done `#4ebf71`, Failed `#e5534b`, Blocked `#9e4a4a`, Gone `#6b6b6b`.
- **Below the line:** the header is at most 8 rows, then a separator joined to the border.
- *To verify:* that Nerd Font glyphs show on the Windows client's console. Until then the kit leaves them out on Windows (`theme.nerdFont`) and pads the label with a space on each side instead.

## Detail content

- **Agent output:** Claude's text in the plain foreground. Tool calls and action files dim, with their mark. Prompts from the host or from a result in a dim label line. A Log tab (and a work's Phases tab) draws Claude's own text as Markdown, as a description is, and each other line in the colours its tmux pane shows (`tui-kit` `ansi.ts`: the pane formatter's codes, mapped onto the theme: red failure, green the focus green, yellow amber, dim dim).
- **A prompt** (a job's Prompt tab: the prompt and the system prompt) is Markdown, drawn as a description is, under a bold green title. So is a work's Plan tab.
- **Command output:** each line's text, with the `HH:MM:SS` time right-aligned and dim. Exit code 0 in bold green, anything else in bold red.
- **Nothing to show:** a single dim sentence saying why and where to look (`No session yet. /new starts one.`).

## Search

- **`/` filters by title.** The input is a one-row field under the panels, behind a `/`, and it only shows while searching.
- **Every word must match**, in any order and any case.
- **Every match is highlighted** in bold black on yellow.
- **While filtered**, the panel's bottom border says `/term · shown of total`.

## Popups and prompts

Every popup uses the same box: pick lists, questions, the client's approval (commands, and a host-pushed update after them), forms.

- **The box:** a rounded border, green, or amber for a question or confirmation. Its title is bold on the top border at the left (`╭─ Title ───╮`); a browser's folder is dim at the right end of the same border. Its keys are a dim, right-aligned last row inside. (Cards' left-and-right-only box, `▕ … ▏`, is for its settings tab; factory's popups don't use it.)
- **Marks:**
  - `▶`: the cursor in a menu or pick list. That row is bold in the border's colour with no background, and the other rows are indented the same width so the labels line up.
  - ` · current`: dim, after what's current where the cursor isn't on it.
  - The suggested choice has no mark: the cursor starts on it.
- **Several choices** (`Modals.pickMany`): each row starts with `✓` (bold green) when chosen and a dim `·` when not; `space` toggles, `enter` keeps the choice, `esc` leaves it as it was. A dim `N chosen` row sits under the list.
- **Detail box** (`pick`'s `detail`): a second rounded box right under a pick list, same width, with a dim border and no key row. The list is placed by its own height (a third of the way down, like every popup) so it doesn't move as the box changes height from row to row; it moves up only when the box wouldn't fit below. Its title is the row under the cursor, and it shows what that row holds. Settings' list has no `/` filter (six rows) and no repo path.
- **Editing in the detail box** (`Modals.docked`): settings' box shows the section's fields as its form lists them (label, value dim), and `enter` ("edit") edits them there: the list stays where it was, unfocused (dim border, no key row, `▶` still on the section), and the form, its text fields, pickers, messages and the saving spinner all open in the box under it, focused. Save or esc gives the list back. The ClickUp folder row is the exception: the folder browser is too wide for the box, so it and the statuses form after it open as popups.
- **Screen keys are off while a popup is up**, apart from quit.
- **List jumps** (`tui-kit` `keymap.ts`), as in vim, wherever `j/k` move a cursor (the main screen's lists and the card's comments, the snapshot screen's footprints, every pick list and the tree): `gg` to the top, `G` to the bottom, `ctrl+d` / `ctrl+u` five rows down / up. A first `g` waits 400 ms for the second; on the main screen a lone `g` still means go on a work, a moment later. Not in a filter or text field, where letters are typed (`ctrl+u` clears a text field).
- **Tree** (`Modals.tree`), like lazygit's file tree, for anything picked from a hierarchy: one column, up to 110 wide. Each item is a row indented two cells per level, with a dim `▼` (its children shown under it) or `▶` (hidden) before an item that has children, then its icon (`tui-kit` `icons.ts`, Nerd Font only), its name, and its tag dim at the row's right edge (`git · main`, `2 lists`). Items you can't pick are dim. The cursor row has the quiet background, as in a panel's list (no `▶` cursor here: `▶` means closed). Where the cursor's item is shows dim at the right end of the top border, and its row number (`4 of 309`) at the right end of the bottom one. Keys: `j/k` move (and the list jumps), `l` opens an item (once open, steps onto its first child), `h` closes it (once closed, steps out to its parent), `enter` picks (or opens / closes what can't be picked), `/` filters what's shown (a match keeps the rows it sits in; the cursor goes to the first match). A tree whose source asks for it (`deepSearch`, ClickUp's) also looks inside closed items, loading them, and says dim `· searching…` until they've come; the rows a match sits in show open (`▼`). The folder browser doesn't: it would walk the disk. In the filter, `ctrl+n/p` move and `esc` goes back to the list, keeping the filter; in the list, `esc` clears a filter first, then goes back. An item that loads shows `loading…` under it until its children come.
  - **Folders** (`Modals.browse`): the folder you're in is the top row, open (enter on it picks it); its folders under it with folder icons (open or closed), repos tagged `git · <branch>`, and its files dim with an icon by kind (TypeScript, Python, Markdown, shell…). `h` on the top row moves up to its parent, the cursor on the folder you came from. `.` dotfiles, `~` home, `t` type a path (from the folder under the cursor).
  - **ClickUp** (onboarding and settings): workspaces, their spaces, their folders (enter picks one, with all its lists; tagged with their list count) and each folder's lists under it (enter picks only that list: `clickup.listIds`, shown as `Folder › List`). `/` finds folders and lists anywhere in it. The workspace starts open when there's only one. A space's icon is in the space's own ClickUp colour when ClickUp sends one (`#rrggbb`, checked), else dim: the one colour on screen that comes from data, not the theme.

  ```
  ╭─ Listen on which address? ────────╮
  │ ▶ 192.168.1.20   en0              │
  │   127.0.0.1      this machine only │
  │            j/k move · enter pick  │
  ╰───────────────────────────────────╯
  ```

**Plain CLI prompts** that run before a TUI starts, such as `just start`'s picker, follow the same marks: `▶` on the cursor row, bold green, the other rows indented, and a dim keys line. They print in the terminal's own colours and leave a one-line summary of the answer behind.

## Keys

Lazygit's, so the look and the hands agree. These are the defaults; the Keyboard screen changes them:

| Key | Does |
|---|---|
| `ctrl+p` | search: go to or run anything |
| `?` | the keys that work here, searchable |
| `ctrl+s` | the sidebar: `j/k` switch screens, `ctrl+s` / `enter` / `esc` close it |
| `ctrl+i` / `ctrl+o` | back to where you were / forward again ("History") |
| `!` | go to what needs you (an amber popup lists them when there are several) |
| `0` / `1` / `2` | focus the detail panel / a section, by the `[n]` in its title |
| `h` / `l` | the left column / the detail panel, stopping at the edges |
| `tab` | into the detail panel and back |
| `/` / `esc` | filter the focused list / clear its filter (Jobs, Works, Cards) |
| `<` / `>` | the detail panel's previous / next tab, from the left column too (focus stays where it is) |
| `J` / `K` | scroll the detail panel's text down / up, from the left column too; a log follows new output again once scrolled back to its end |
| `j` / `k` | move; scroll in a detail panel, or move between its References |
| `J` / `K` | scroll the detail panel from a list, without leaving the list |
| `[` / `]` | the focused panel's tabs |
| `enter` | in a list: open; on a reference: go to it |
| `/` / `esc` | filter / clear |
| `q` | quit |

**In code**, no screen or popup looks for a key by name, except the ones that can't be changed (`enter`, `esc`, `tab`, the arrows, `backspace`, `ctrl+c`):
- **A new key** is a row in `tui-kit` `actions.ts`: an id, a name, where it works and its default keys. A test fails when two clash or one isn't used.
- **`MODES`** there says which places work together. Two actions may share a key only when they're never in the same mode.
- **Screens** get action ids (`act`), not keypresses. `Keys` turns one into the other, and waits 400 ms after a press that may be the first of two.
- **Every key shown** (bars, popup key rows, `[n]` in titles, sentences) comes from `keymap.hint`, `pair` or `say`, and is drawn again on `keymap.onChange`.

## Keys popup

`?` on any screen opens its keys (`Modals.help`), after lazygit's: a section for the screen, then **General** (moving, and what works on every screen). A section's name is bold green. A row is the action's keys, with the ones that can't be changed dim, then its name. `j/k` move, `/` searches as in the tree (`esc` keeps the search, a second `esc` clears it), and `enter` runs the row. `?` or `esc` close it. A screen's own `enter` and `tab` are listed from its `fixed`; `enter` on those only closes the popup. It keeps its height while you search.

## Keyboard screen

Every action in a table: its name, where it works (dim) and its keys, with the ones that can't be changed dim after them (`tui` `keyboard-screen.ts`). An amber `•` on the right marks one that isn't the default.

- **Search:** `/` types in the row above the table, as in the tree. Every word has to be in the name, the place or the keys, and is marked. `ctrl+n/p` move while typing. `esc` goes back to the list and keeps the search; `esc` in the list clears it.
- **Keys:** `enter` changes a key, `a` adds one, `d` removes one, `r` goes back to the default, `R` does that for all of them after a question. With several keys, `enter` and `d` ask which.
- **Recording** (`Modals.record`), as in VS Code: a popup shows each press as a lime pill, two at most, and a third starts over. Under them: `free`, what uses the key (amber), or why it can't be one (red). `enter` saves and `esc` cancels.
- **A key that's taken:** an amber question. A change swaps the two; an added key is taken from the other action, if that has another. When a swap would clash somewhere else, nothing changes and a popup says why.
- **The sidebar and Quit** always keep a key, so you can't lock yourself out.
- **Saved** in `~/.config/factory/config.json` under `keys`, only what differs from the defaults. What can't be read there is left out.

## Snapshot screen (`<alias> snapshot`)

What factory changed on ClickUp for a project, like `git log --decorate`:

```
╭ [1]─Project ─────────────────────────────────────────────────────────╮╭ [0]─Footprint ───────────────────────────────╮
│ meridian → Testing - Software Factory  ~/dev/meridian                ││ Before any footprint                         │
╰──────────────────────────────────────────────────────────────────────╯│                                              │
╭ [2]─Footprints ──────────────────────────────────────────────────────╮│ A snapshot here undoes everything factory    │
│ 5s   WO-1 [PROJ-1] Add SSO button · status ai working → review     – ││ has changed on ClickUp for this project.     │
│ 5s   WO-1 [PROJ-1] Add SSO button · comment + “Pull request for W… – ││                                              │
│ 5s   WO-1 [PROJ-2] Fix the CSV export · status to do → ai working  • ││ Snapshots  clean                             │
│ 5s   WO-1 [PROJ-1] Add SSO button · status ready for ai → ai work… – ││                                              │
│ 5s   WO-1 [PROJ-1] Add SSO button · status to d…  ◆ before go WO-1 – ││                                              │
│      start: before any footprint                           ◆ clean · ││                                              │
│                                                                      ││                                              │
```

- **Rows:** one per footprint, newest first: the time column, `WO-n`, the card, the kind (`status`, `comment +` for one factory wrote, `comment ~` for one it edited, `tag +`/`tag −`), and the change. The mark is a green `•` while the change is still in ClickUp and a dim `–` once a restore undid it. The last row, `start`, stands for "before any footprint".
- **Snapshots** are tags on the row they sit at, at the row's right: `◆ name`, bold green for yours and dim for the automatic `before go WO-n`.
- **Keys:** `t` tags the row under the cursor, `r` restores the snapshot on or below it, `d` deletes a tag, `enter`/`l` the detail, `1` the project (`enter` switches).
- **Restore** goes through popups: the final diff (`N footprints → M requests`, one line per request, `?` and amber for a change someone made since), then an amber question for each of those with **Keep theirs** as the default, then a last confirm (default **Not now**), then what happened: restored, kept, already as it was, failed (red).

## Knowledge screen

Laid out like the Snapshot screen, with three panels at the left (`tui` `knowledge-screen.ts`):

```
╭ [1]─Project ───────────────────────────────────────╮╭ [0]─Entry ──────────────────╮
│ demo-shop  ~/dev/demo-shop                         ││ Seed the db before e2e      │
╰────────────────────────────────────────────────────╯│                             │
╭ [2]─Knowledge ── Project·Global·To review 1·Limits ╮│ Kind      context · project │
│ 2d   Seed the db before e2e                      • ││ Used      given to 14 runs  │
╰────────────────────────────────────────────────────╯│                             │
╭ [3]─History · demo-shop ───────────────────────────╮│ Run `just seed` first.      │
│ 2d   learn added Seed the db before e2e          • ││                             │
╰────────────────────────────────────────────────────╯╰─────────────────────────────╯
```

- **Marks:** green `•` in use, dim `•` a preset, dim `–` archived or turned down, amber `?` waiting for you.
- **Step pills:** each entry row has a grey pill (`theme.gone`, a tag, not a state) for every step whose agents get it, right-aligned before the mark: `Grouping`, `Planning`, `Development`, `Testing`, `Learning`, `Pruning`. They come from `givenTo` in core, the same rule the runs are given entries by: a script only where there's Bash (Development, Testing), a preset its own step, none for a limitation or an archived entry. The detail's `Steps` row names the same steps. A list row's `pills` (`tui-kit` `RowList`) are left out when they'd leave the title under 10 cells.
- **Learned settings** (a project setting learning changed and you approved) are rows at the top of the Project tab, as they aren't entries: `agent.testCommand = (empty)` with a dim `setting`, the newest change of each. Once the setting has another value, the row is a dim `–` with `changed since`. The detail is the change, with a `Now` row saying whether it's still in effect.
- **The history** is of the tab's scope: the project's, or the global one on Global and Limits.
- **Approving** needs the proposal's end to have been on screen, then an amber question with **Not now** as the default.

## Where things stand

The kit is `packages/tui-kit`:
- `theme.ts`: the palette, `initTheme`;
- `panel.ts`: borders, titles, tabs, thumbs, joined rules and footers;
- `sidebar.ts`: the sidebar of screens;
- `actions.ts` and `keymap.ts`: what every key does, and the changes to it;
- `full-keys.ts`: asks the terminal for keys such as `ctrl+shift+n` as they are;
- `fuzzy.ts`: fuzzy matching;
- `list.ts`: `RowList`, plus the 150 ms ticker for spinners and scrolling titles;
- `log.ts`: `OutputLog`;
- `bar.ts`: the bottom bar;
- `popup.ts`: the popup box;
- `modals.ts`: popups that ask and resolve with the answer (pick list, several choices, text field, confirm, message, busy, tree, folder browser, command palette and key recorder), one at a time;
- `browse.ts`: what the folder browser lists (folders first, repos and their branch);
- `text.ts`: pills, marks, the time column and `plain()` for untrusted text;
- `markdown.ts`: Markdown (a card's description) as styled lines.
- `ansi.ts`: a line with terminal colour codes as styled text in the theme's colours.

| Rule | main screen | onboarding | settings |
|---|---|---|---|
| Palette module | ✓ | ✓ | ✓ |
| Titles left, tabs right on the border | ✓ | n/a | n/a |
| Scrollbar in the border | ✓ | n/a | n/a |
| Quiet cursor | ✓ | n/a | n/a |
| Focused section grows | ✓ | n/a | n/a |
| Lazygit keys | ✓ | ✓ (j/k, enter, esc) | ✓ (j/k, enter, esc) |
| Bottom bar | ✓ | (the main screen's) | (the main screen's) |
| List rows (time, mark) | ✓ | n/a | n/a |
| Detail header with a pill | ✓ | n/a | n/a |
| Popup box, `▶` cursor | ✓ | ✓ | ✓ |
| Search (`/` filter, highlighted matches) | -- | `/` filters pick lists; no highlight yet | `/` filters pick lists; no highlight yet |

The main screen's work detail has Overview (with the stage strip, then its budget split by card and its cost split by stage, as "Split bars" says), Phases and Plan tabs. Phases has a sidebar on the left of the log: the work's planning, development, testing, delivery and learn runs, one row per attempt, in the order they started (a failed Development, the learn after it, the planning again), each with its mark (spinner, green `✓`, red `✗`), then the stages still to come as a dim `○` and dim name. The selected one is drawn as "Borders" says for a sidebar. Its rows aren't focused one by one: with the detail focused, `j/k` pick another phase that has run (future ones are skipped) and `J/K` scroll its log. `enter` or `l` focus the log (outlined in green, the rest of the panel dim green, as "Borders" says): then `j/k`, `ctrl+d/u` and `gg`/`G` scroll it, and `h` or `esc` go back to the phases. The newest is picked by default and followed as new phases start, until you move; back on the newest, it follows again. A running phase's log refreshes every 2 s; `g`, `x` and `s` confirm in amber popups, and `a` suspends the screen for `tmux attach`.

The Knowledge screen follows the palette, borders, tabs, thumb, bar, list and key rules. It has no `/` filter; `ctrl+p` finds entries.

The Logs, Status and Keyboard screens follow the palette, borders, bar, list and key rules; they have no detail panel or tabs. Only Keyboard has a `/` filter.

Onboarding and settings are popups over the main screen (`tui-kit/src/modals.ts`: pick lists, text fields, confirmations, a busy spinner), so they have no panels of their own.
