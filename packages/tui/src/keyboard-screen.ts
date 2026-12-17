// The Keyboard screen: every action and its keys, in a table you can search, and change. Changes work at once, and are
// saved in the machine config (~/.config/factory/config.json), so they're the same for every project.
import { writeConfigFile } from "@factory/core";
import { type Action, type ActionId, ACTIONS, Bar, dimSeg, keymap, Keys, keys, marked, Modals, Panel, plain, queryWords, type Row, RowList, rowsOf, type Seg, showKey, styled, theme, wordHits } from "@factory/tui-kit";
import { BoxRenderable, type KeyEvent, TextRenderable } from "@opentui/core";
import type { Screen, ScreenContext } from "./shell.ts";

const ALL: readonly Action[] = ACTIONS;
const idOf = (a: Action) => a.id as ActionId;
const NAME_W = Math.max(...ALL.map((a) => a.name.length));
const PLACE_W = Math.max(...ALL.map((a) => a.place.length));
const quoted = (list: Action[]) => list.map((a) => `“${a.name}” (${a.place})`).join(" and ");

export function mountKeyboard(
  { renderer, parent }: Pick<ScreenContext, "renderer" | "parent">,
  save: (keys: Record<string, string[]>) => void = (keys) => void writeConfigFile({ keys }),
): Screen {
  const root = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", height: "100%" });
  const panel = new Panel(renderer, { name: "Keyboard", box: { flexGrow: 1 } });
  const filterRow = new TextRenderable(renderer, { content: "", paddingX: 1, height: 1, flexShrink: 0, wrapMode: "none" });
  const head = new TextRenderable(renderer, {
    content: styled([dimSeg(`${"Action".padEnd(NAME_W)}  ${"Where".padEnd(PLACE_W)}  Keys`)]),
    paddingX: 1,
    height: 1,
    flexShrink: 0,
    wrapMode: "none",
  });
  const list = new RowList(renderer);
  list.showTime = false;
  list.empty = "Nothing matches.";
  panel.add(filterRow);
  panel.add(head);
  panel.add(list.node);
  panel.scrollsWith(list);
  panel.focused = true;
  list.focused = true;
  const bar = new Bar(renderer);
  root.add(panel.node);
  root.add(bar.node);
  parent.add(root);
  const modals = new Modals(renderer, parent);

  let filter: string | null = null;
  // Whether keys go to the filter, or move in the list (the filter can stay while you do).
  let typing = false;
  let note = "";
  let error = "";
  let shown: readonly Action[] = ALL;

  const selected = () => ALL.find((a) => a.id === list.selected?.id);
  const keysShown = (a: Action) => [...keymap.keysOf(idOf(a)).map(showKey), ...(a.fixed ?? [])];
  const row = (a: Action, words: string[]): Row => {
    const own = keymap.keysOf(idOf(a)).length;
    const cells = keysShown(a).flatMap((k, i): Seg[] => [...(i ? [{ text: "  " }] : []), ...marked(k, wordHits(words, k), i < own ? {} : { fg: theme.dim })]);
    return {
      id: a.id,
      title: a.name,
      cells: [
        { text: marked(a.name, wordHits(words, a.name)), width: NAME_W },
        { text: marked(a.place, wordHits(words, a.place), { fg: theme.dim }), width: PLACE_W },
        { text: cells.length ? cells : [dimSeg("no key")], width: 0 },
      ],
      mark: keymap.changed(idOf(a)) ? { text: "•", fg: theme.waiting } : undefined,
    };
  };
  const renderFooter = () => {
    const at = shown.findIndex((a) => a.id === list.selected?.id);
    panel.footer = shown.length ? `${at + 1} of ${shown.length}` : "";
    panel.node.requestRender();
  };
  const renderBar = () =>
    bar.set({
      error: error ? plain(error) : undefined,
      keys: typing
        ? keys(["type", "search"], [keymap.pair("typing.next", "typing.prev"), "move"], ["enter", "change"], ["esc", "to the list"])
        : keys(
            [keymap.pair("move.down", "move.up"), "move"],
            [keymap.hint("keyboard.filter"), "search"],
            ["enter", "change"],
            [keymap.hint("keyboard.add"), "add"],
            [keymap.hint("keyboard.remove"), "remove"],
            [keymap.hint("keyboard.reset"), "default"],
            [keymap.hint("keyboard.reset-all"), "all defaults"],
            ...(filter ? [["esc", "clear search"] as [string, string]] : []),
            [keymap.hint("app.help"), "keys"],
            [keymap.hint("app.screens"), "screens"],
            [keymap.hint("app.quit"), "quit"],
          ),
      state: note ? [plain(note)] : [],
    });
  // `again`: searches again. Not when a key changed: its row would go from under the cursor if the old key was searched for.
  const render = (again = true) => {
    const words = queryWords(filter ?? "");
    if (again) shown = ALL.filter((a) => {
      const text = [a.name, a.place, ...keysShown(a)].join(" ").toLowerCase();
      return words.every((w) => text.includes(w));
    });
    const on = list.selected?.id;
    list.setRows(shown.map((a) => row(a, words)));
    // What it was on isn't shown any more: the first that is.
    if (shown[0] && !shown.some((a) => a.id === on)) list.select(shown[0].id);
    filterRow.visible = filter !== null;
    filterRow.content = styled([
      typing ? { text: `/${plain(filter ?? "")}`, bold: true } : dimSeg(`/${plain(filter ?? "")}`),
      ...(typing ? [{ text: "▏", fg: theme.focus }] : []),
      dimSeg(`  ${shown.length} shown`),
    ]);
    renderFooter();
    renderBar();
  };
  list.onMove = renderFooter;

  const tell = (text: string) => {
    note = text;
    renderBar();
  };
  const saved = (text: string) => {
    error = "";
    try {
      save(keymap.overrides());
    } catch (err) {
      error = `not saved, so only until you quit: ${err instanceof Error ? err.message : String(err)}`;
    }
    tell(text);
  };

  // Which of an action's keys, asked only when there are several. Null: none picked.
  const whichKey = async (a: Action, title: string): Promise<string | null> => {
    const own = keymap.keysOf(idOf(a));
    return own.length > 1 ? modals.pick(title, own.map((k) => ({ label: showKey(k), value: k })), { filter: false }) : (own[0] ?? null);
  };

  // Records a key for an action: in place of `old`, or one more (null).
  const record = async (a: Action, old: string | null) => {
    const id = idOf(a);
    const key = await modals.record(a.name, id, {
      says: (k) => {
        if (keymap.keysOf(id).includes(k)) return dimSeg("it has this key already");
        const by = keymap.taken(id, k);
        return by.length ? { text: `used by ${quoted(by)}`, fg: theme.waiting } : dimSeg("free");
      },
    });
    if (key === null || keymap.keysOf(id).includes(key)) return;
    const by = keymap.taken(id, key);
    if (by.length) {
      const what = old === null ? `Take it from there? ${by.length > 1 ? "They keep their" : "It keeps its"} other keys.` : `Swap, so ${by.length > 1 ? "they get" : "it gets"} ${showKey(old)}?`;
      const body: Seg[][] = [[{ text: `${showKey(key)} is used by ${quoted(by)}.` }], [{ text: what }]];
      if (!(await modals.confirm(`${showKey(key)} is taken`, body, old === null ? "Take it" : "Swap", "Leave it"))) return;
    }
    const why = keymap.give(id, old, key);
    if (why) return modals.message("Nothing changed", [[{ text: `${why}.` }]], "ask");
    saved(`${a.name}: ${keysShown(a).join(", ")}`);
  };

  const change = async () => {
    const a = selected();
    if (!a) return;
    if (!keymap.keysOf(idOf(a)).length) return record(a, null);
    const old = await whichKey(a, `Change which key of “${a.name}”?`);
    if (old !== null) await record(a, old);
  };
  const remove = async () => {
    const a = selected();
    if (!a) return;
    if (!keymap.keysOf(idOf(a)).length) return tell("no key to remove");
    const key = await whichKey(a, `Remove which key of “${a.name}”?`);
    if (key === null) return;
    const why = keymap.remove(idOf(a), key);
    if (why) tell(why);
    else saved(`${a.name}: ${showKey(key)} removed`);
  };
  const reset = () => {
    const a = selected();
    if (!a) return;
    if (!keymap.changed(idOf(a))) return tell("already the default");
    const also = keymap.reset(idOf(a));
    saved(`${a.name} is back to the default${also.length ? `, and so is ${quoted(also)}` : ""}`);
  };
  const resetAll = async () => {
    const n = Object.keys(keymap.overrides()).length;
    if (!n) return tell("all are the defaults already");
    if (!(await modals.confirm("All back to the defaults?", [[{ text: `${n} ${n === 1 ? "action has" : "actions have"} other keys now.` }]], "Reset all", "Keep them", { safe: true }))) return;
    keymap.resetAll();
    saved("all back to the defaults");
  };

  const act = (id: ActionId) => {
    const rows = rowsOf(id);
    if (rows !== null) return list.move(rows);
    switch (id) {
      case "keyboard.filter":
        typing = true;
        filter ??= "";
        return render();
      case "keyboard.add": {
        const a = selected();
        return void (a && modals.run(() => record(a, null)));
      }
      case "keyboard.remove":
        return void modals.run(remove);
      case "keyboard.reset":
        return reset();
      case "keyboard.reset-all":
        return void modals.run(resetAll);
      case "typing.delete-word":
        filter = (filter ?? "").replace(/\S*\s*$/, "");
        return render();
    }
  };
  const typed = new Keys(act);
  // A popup's keys, the filter's while it's typed in, and enter and esc.
  const onKey = (k: KeyEvent) => {
    if (modals.key(k)) return;
    const id = typing ? typed.press("typing", k) : null;
    if (id === "waiting") return;
    if (id) return act(id);
    if (k.name === "return" || k.name === "enter") return void modals.run(change);
    if (k.name === "escape") {
      // In the filter: back to the list, and the filter stays. In the list: clear it.
      if (typing && filter) typing = false;
      else {
        typing = false;
        filter = null;
      }
      return render();
    }
    if (!typing) return;
    if (k.name === "backspace") filter = (filter ?? "").slice(0, -1);
    else if (!k.ctrl && !k.meta && k.sequence.length === 1 && k.sequence >= " " && k.sequence !== "\x7f") filter = (filter ?? "") + k.sequence;
    else return;
    render();
  };

  const offKeys = keymap.onChange(() => render(false));
  render();

  return {
    mode: "keyboard",
    fixed: [
      { keys: ["enter"], name: "Change a key" },
      { keys: ["esc"], name: "Clear the search" },
    ],
    act,
    key: onKey,
    paste: (text) => {
      if (modals.paste(text) || !typing) return;
      filter = (filter ?? "") + text.replace(/\s+/g, " ");
      render();
    },
    busy: () => modals.open || typing,
    unmount: () => {
      offKeys();
      typed.forget();
      list.destroy();
    },
  };
}
