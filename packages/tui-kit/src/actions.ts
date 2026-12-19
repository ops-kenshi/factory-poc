// Everything a key does in the TUI, with the keys it has at first. The Keyboard screen lists these, in this order.
// `fixed`: keys that always do it too, and can't be taken away.
export type Place = "Everywhere" | "Moving" | "Factory" | "Snapshots" | "Knowledge" | "Keyboard" | "Popups" | "Pickers" | "Search" | "Typing" | "Text fields";
export type Action = { id: string; name: string; place: Place; keys: string[]; fixed?: string[]; /** It can't be left without a key. */ needed?: boolean };

export const ACTIONS = [
  { id: "app.search", name: "Search", place: "Everywhere", keys: ["ctrl+p"] },
  { id: "app.help", name: "Show the keys", place: "Everywhere", keys: ["?"] },
  { id: "app.screens", name: "Open the sidebar", place: "Everywhere", keys: ["ctrl+s"], needed: true },
  { id: "app.quit", name: "Quit", place: "Everywhere", keys: ["q"], needed: true },
  { id: "app.back", name: "Back to where you were", place: "Everywhere", keys: ["ctrl+i"] },
  { id: "app.forward", name: "Forward again", place: "Everywhere", keys: ["ctrl+o"] },
  { id: "app.needs-you", name: "Go to what needs you", place: "Everywhere", keys: ["!"] },

  { id: "move.down", name: "Down", place: "Moving", keys: ["j"], fixed: ["down"] },
  { id: "move.up", name: "Up", place: "Moving", keys: ["k"], fixed: ["up"] },
  { id: "move.top", name: "To the top", place: "Moving", keys: ["g g"] },
  { id: "move.bottom", name: "To the bottom", place: "Moving", keys: ["G"] },
  { id: "move.page-down", name: "Five rows down", place: "Moving", keys: ["ctrl+d"] },
  { id: "move.page-up", name: "Five rows up", place: "Moving", keys: ["ctrl+u"] },

  { id: "factory.project", name: "Project panel", place: "Factory", keys: ["1"] },
  { id: "factory.jobs", name: "Jobs panel", place: "Factory", keys: ["2"] },
  { id: "factory.works", name: "Works panel", place: "Factory", keys: ["3"] },
  { id: "factory.cards", name: "Cards panel", place: "Factory", keys: ["4"] },
  { id: "factory.detail", name: "Detail panel", place: "Factory", keys: ["0", "l"], fixed: ["right"] },
  { id: "factory.left", name: "Back to the lists", place: "Factory", keys: ["h"], fixed: ["left"] },
  { id: "factory.tab-prev", name: "Previous tab of the panel", place: "Factory", keys: ["["] },
  { id: "factory.tab-next", name: "Next tab of the panel", place: "Factory", keys: ["]"] },
  { id: "factory.filter", name: "Filter the focused list", place: "Factory", keys: ["/"] },
  { id: "factory.detail-tab-prev", name: "Previous tab of the detail", place: "Factory", keys: ["<"] },
  { id: "factory.detail-tab-next", name: "Next tab of the detail", place: "Factory", keys: [">"] },
  { id: "factory.detail-down", name: "Scroll the detail down", place: "Factory", keys: ["J"] },
  { id: "factory.detail-up", name: "Scroll the detail up", place: "Factory", keys: ["K"] },
  { id: "factory.go", name: "Go on: start or retry a work or job", place: "Factory", keys: ["g"] },
  { id: "factory.stop", name: "Stop a work's running stage", place: "Factory", keys: ["s"] },
  { id: "factory.cancel", name: "Cancel a work", place: "Factory", keys: ["x"] },
  { id: "factory.replan", name: "Plan a stuck work again", place: "Factory", keys: ["P"] },
  { id: "factory.note", name: "Retry or start a work with a note", place: "Factory", keys: ["n"] },
  { id: "factory.attach", name: "Attach to the Claude session", place: "Factory", keys: ["a"] },
  { id: "factory.open", name: "Open in the browser", place: "Factory", keys: ["o"] },
  { id: "factory.sync", name: "Sync now", place: "Factory", keys: ["r"] },
  { id: "factory.regroup", name: "Regroup cards", place: "Factory", keys: ["R"] },
  { id: "factory.auto-group", name: "Turn automatic grouping on or off", place: "Factory", keys: ["A"] },
  { id: "factory.settings", name: "Settings", place: "Factory", keys: [","] },
  { id: "factory.projects", name: "Switch project", place: "Factory", keys: ["p"] },

  { id: "snapshots.project", name: "Project panel", place: "Snapshots", keys: ["1"] },
  { id: "snapshots.footprints", name: "Footprints panel", place: "Snapshots", keys: ["2"] },
  { id: "snapshots.detail", name: "Detail panel", place: "Snapshots", keys: ["0", "l"], fixed: ["right"] },
  { id: "snapshots.left", name: "Back to the list", place: "Snapshots", keys: ["h"], fixed: ["left"] },
  { id: "snapshots.tag", name: "New snapshot", place: "Snapshots", keys: ["t"] },
  { id: "snapshots.restore", name: "Restore a snapshot", place: "Snapshots", keys: ["r"] },
  { id: "snapshots.delete", name: "Delete a snapshot", place: "Snapshots", keys: ["d"] },
  { id: "snapshots.projects", name: "Switch project", place: "Snapshots", keys: ["p"] },

  { id: "knowledge.project", name: "Project panel", place: "Knowledge", keys: ["1"] },
  { id: "knowledge.list", name: "Knowledge panel", place: "Knowledge", keys: ["2"] },
  { id: "knowledge.history", name: "History panel", place: "Knowledge", keys: ["3"] },
  { id: "knowledge.detail", name: "Detail panel", place: "Knowledge", keys: ["0", "l"], fixed: ["right"] },
  { id: "knowledge.left", name: "Back to the lists", place: "Knowledge", keys: ["h"], fixed: ["left"] },
  { id: "knowledge.tab-prev", name: "Previous tab", place: "Knowledge", keys: ["["] },
  { id: "knowledge.tab-next", name: "Next tab", place: "Knowledge", keys: ["]"] },
  { id: "knowledge.detail-down", name: "Scroll the detail down", place: "Knowledge", keys: ["J"] },
  { id: "knowledge.detail-up", name: "Scroll the detail up", place: "Knowledge", keys: ["K"] },
  { id: "knowledge.new", name: "New entry", place: "Knowledge", keys: ["n"] },
  { id: "knowledge.edit", name: "Edit an entry", place: "Knowledge", keys: ["e"] },
  { id: "knowledge.approve", name: "Approve", place: "Knowledge", keys: ["A"] },
  { id: "knowledge.archive", name: "Archive or turn down", place: "Knowledge", keys: ["x"] },
  { id: "knowledge.bring-back", name: "Bring back an archived entry", place: "Knowledge", keys: ["u"] },
  { id: "knowledge.pin", name: "Pin or unpin an entry", place: "Knowledge", keys: ["t"] },
  { id: "knowledge.restore", name: "Restore from history", place: "Knowledge", keys: ["r"] },
  { id: "knowledge.prune", name: "Prune now", place: "Knowledge", keys: ["P"] },
  { id: "knowledge.projects", name: "Switch project", place: "Knowledge", keys: ["p"] },

  { id: "keyboard.filter", name: "Search the keys", place: "Keyboard", keys: ["/"] },
  { id: "keyboard.add", name: "Add a key", place: "Keyboard", keys: ["a"] },
  { id: "keyboard.remove", name: "Remove a key", place: "Keyboard", keys: ["d"] },
  { id: "keyboard.reset", name: "Back to the default", place: "Keyboard", keys: ["r"] },
  { id: "keyboard.reset-all", name: "All back to the defaults", place: "Keyboard", keys: ["R"] },

  { id: "popup.filter", name: "Filter the list", place: "Popups", keys: ["/"] },
  { id: "popup.choose", name: "Choose (where several can be)", place: "Popups", keys: ["space", "x"] },

  { id: "picker.open", name: "Open a folder", place: "Pickers", keys: ["l"], fixed: ["right"] },
  { id: "picker.close", name: "Close a folder", place: "Pickers", keys: ["h"], fixed: ["left"] },
  { id: "picker.filter", name: "Filter the tree", place: "Pickers", keys: ["/"] },
  { id: "picker.dotfiles", name: "Show dotfiles", place: "Pickers", keys: ["."] },
  { id: "picker.home", name: "Home folder", place: "Pickers", keys: ["~"] },
  { id: "picker.type", name: "Type a path", place: "Pickers", keys: ["t"] },

  { id: "search.browser", name: "Open the result in the browser", place: "Search", keys: ["ctrl+o"] },
  { id: "search.scroll-down", name: "Scroll the preview down", place: "Search", keys: ["ctrl+d"] },
  { id: "search.scroll-up", name: "Scroll the preview up", place: "Search", keys: ["ctrl+u"] },

  { id: "typing.next", name: "Next result while typing", place: "Typing", keys: ["ctrl+n"], fixed: ["down"] },
  { id: "typing.prev", name: "Previous result while typing", place: "Typing", keys: ["ctrl+p"], fixed: ["up"] },
  { id: "typing.delete-word", name: "Delete a word", place: "Typing", keys: ["ctrl+w"] },
  { id: "text.clear", name: "Clear the field", place: "Text fields", keys: ["ctrl+u"] },
] as const satisfies Action[];

export type ActionId = (typeof ACTIONS)[number]["id"];

/** What has the keys, and the places whose actions work there, first come first served. Two actions can't share a key
 * when they work in one of these together. */
export const MODES = {
  factory: ["Factory", "Moving", "Everywhere"],
  snapshots: ["Snapshots", "Moving", "Everywhere"],
  knowledge: ["Knowledge", "Moving", "Everywhere"],
  keyboard: ["Keyboard", "Moving", "Everywhere"],
  // Logs and Status: nothing of their own.
  plain: ["Moving", "Everywhere"],
  popup: ["Popups", "Moving", "Typing"],
  picker: ["Pickers", "Moving", "Typing"],
  typing: ["Typing"],
  search: ["Search", "Typing"],
  text: ["Text fields"],
} as const satisfies Record<string, Place[]>;
export type Mode = keyof typeof MODES;
/** Where letters are typed, so a plain one can't be a key. */
export const TYPED: Place[] = ["Search", "Typing", "Text fields"];
