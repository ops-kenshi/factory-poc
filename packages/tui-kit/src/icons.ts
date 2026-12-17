// Nerd Font icons for tree rows (folders and files as lazygit draws them, ClickUp's hierarchy). Colours come from the
// theme. With no Nerd Font (theme.nerdFont off) there are no icons: rows are just indented names.
import type { RGBA } from "@opentui/core";
import { theme } from "./theme.ts";

export type Icon = { glyph: string; fg?: RGBA };

// Font Awesome glyphs (the same code points in every Nerd Font).
const FA = {
  folder: "",
  folderOpen: "",
  file: "",
  fileCode: "",
  fileImage: "",
  fileArchive: "",
  filePdf: "",
  terminal: "",
  cog: "",
  lock: "",
  book: "",
  database: "",
  git: "",
  users: "",
  square: "",
  list: "",
  industry: "\uf275",
  camera: "\uf030",
  graduationCap: "\uf19d",
  heartbeat: "\uf21e",
  keyboard: "\uf11c",
};
// Devicons and Seti glyphs, for the languages where a Nerd Font has a mark of its own.
const DEV = { python: "", javascript: "", typescript: "", json: "", markdown: "", docker: "" };

// By extension (lowercase, no dot), then by whole name.
const BY_EXT: Record<string, () => Icon> = {
  ts: () => ({ glyph: DEV.typescript, fg: theme.blue }),
  tsx: () => ({ glyph: DEV.typescript, fg: theme.blue }),
  js: () => ({ glyph: DEV.javascript, fg: theme.yellow }),
  jsx: () => ({ glyph: DEV.javascript, fg: theme.yellow }),
  mjs: () => ({ glyph: DEV.javascript, fg: theme.yellow }),
  py: () => ({ glyph: DEV.python, fg: theme.yellow }),
  json: () => ({ glyph: DEV.json, fg: theme.yellow }),
  md: () => ({ glyph: DEV.markdown, fg: theme.cyan }),
  sh: () => ({ glyph: FA.terminal, fg: theme.pending }),
  zsh: () => ({ glyph: FA.terminal, fg: theme.pending }),
  bash: () => ({ glyph: FA.terminal, fg: theme.pending }),
  toml: () => ({ glyph: FA.cog, fg: theme.dim }),
  yml: () => ({ glyph: FA.cog, fg: theme.dim }),
  yaml: () => ({ glyph: FA.cog, fg: theme.dim }),
  ini: () => ({ glyph: FA.cog, fg: theme.dim }),
  lock: () => ({ glyph: FA.lock, fg: theme.dim }),
  sql: () => ({ glyph: FA.database, fg: theme.cyan }),
  db: () => ({ glyph: FA.database, fg: theme.cyan }),
  sqlite: () => ({ glyph: FA.database, fg: theme.cyan }),
  png: () => ({ glyph: FA.fileImage, fg: theme.lime }),
  jpg: () => ({ glyph: FA.fileImage, fg: theme.lime }),
  jpeg: () => ({ glyph: FA.fileImage, fg: theme.lime }),
  gif: () => ({ glyph: FA.fileImage, fg: theme.lime }),
  svg: () => ({ glyph: FA.fileImage, fg: theme.lime }),
  pdf: () => ({ glyph: FA.filePdf, fg: theme.failure }),
  zip: () => ({ glyph: FA.fileArchive, fg: theme.dim }),
  gz: () => ({ glyph: FA.fileArchive, fg: theme.dim }),
  tar: () => ({ glyph: FA.fileArchive, fg: theme.dim }),
  txt: () => ({ glyph: FA.file, fg: theme.blue }),
  html: () => ({ glyph: FA.fileCode, fg: theme.pending }),
  css: () => ({ glyph: FA.fileCode, fg: theme.blue }),
  go: () => ({ glyph: FA.fileCode, fg: theme.cyan }),
  rs: () => ({ glyph: FA.fileCode, fg: theme.pending }),
};
const BY_NAME: Record<string, () => Icon> = {
  dockerfile: () => ({ glyph: DEV.docker, fg: theme.blue }),
  justfile: () => ({ glyph: FA.terminal, fg: theme.pending }),
  makefile: () => ({ glyph: FA.terminal, fg: theme.pending }),
  license: () => ({ glyph: FA.book, fg: theme.dim }),
  ".gitignore": () => ({ glyph: FA.git, fg: theme.pending }),
  ".gitmodules": () => ({ glyph: FA.git, fg: theme.pending }),
  ".env": () => ({ glyph: FA.cog, fg: theme.yellow }),
};

const on = (icon: Icon): Icon | undefined => (theme.nerdFont ? icon : undefined);

/** A folder: open when its children are shown. */
export const folderIcon = (open = false): Icon | undefined => on({ glyph: open ? FA.folderOpen : FA.folder, fg: theme.dim });

/** A file, by its name. */
export function fileIcon(name: string): Icon | undefined {
  const lower = name.toLowerCase();
  const byName = BY_NAME[lower] ?? (lower.startsWith(".env") ? BY_NAME[".env"] : undefined);
  if (byName) return on(byName());
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
  return on((BY_EXT[ext] ?? (() => ({ glyph: FA.file, fg: theme.dim })))());
}

/** ClickUp's hierarchy: a workspace, a space (in its own colour where ClickUp gives one), a list. Folders use
 * folderIcon. */
export const workspaceIcon = (): Icon | undefined => on({ glyph: FA.users, fg: theme.dim });
export const spaceIcon = (color?: RGBA): Icon | undefined => on({ glyph: FA.square, fg: color ?? theme.dim });
export const listIcon = (): Icon | undefined => on({ glyph: FA.list, fg: theme.dim });

/** The sidebar's screens. All wide ones, about a cell and a half, so each sits the same in its pill. */
export const screenIcon = (screen: "factory" | "snapshots" | "knowledge" | "logs" | "status" | "keyboard"): Icon | undefined =>
  on({ glyph: { factory: FA.industry, snapshots: FA.camera, knowledge: FA.graduationCap, logs: FA.terminal, status: FA.heartbeat, keyboard: FA.keyboard }[screen] });
