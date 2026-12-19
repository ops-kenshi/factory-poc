// Local images in a PR description: `![alt](path)` and `<img src="path">` whose source is a file on this machine, not a
// URL. Found here, and swapped for GitHub's uploaded copies, without touching anything else in the text.
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";

// ![alt](path), ![alt](<path with spaces>), either with an optional "title".
const MARKDOWN = /!\[(?<alt>[^\]]*)\]\(\s*(?:<(?<angled>[^>\n]+)>|(?<bare>[^)\s]+))(?:\s+"[^"\n]*")?\s*\)/g;
const HTML = /<img\b[^>]*?\bsrc\s*=\s*(?<q>["'])(?<src>.*?)\k<q>[^>]*>/gi;
const HTML_ALT = /\balt\s*=\s*(["'])(.*?)\1/i;
// Fenced code and HTML comments: an image there is an example, not one to upload.
const SKIPPED = /^(`{3,}|~{3,})[\s\S]*?^\1|<!--[\s\S]*?-->/gm;
// A scheme (https:, data:, file: …) means it isn't a plain local path.
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export interface LocalImage {
  // Where it sits in the text: the whole `![..](..)`, or only an `<img>`'s src value.
  start: number;
  end: number;
  alt: string;
  source: string;
  // The file it names.
  path: string;
  markdown: boolean;
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function resolve(source: string, root: string): string {
  const p = source === "~" || source.startsWith("~/") ? join(homedir(), source.slice(2)) : source;
  return normalize(isAbsolute(p) ? p : join(root, p));
}

const isFile = (p: string) => existsSync(p) && statSync(p).isFile();

// The local images in `body`, in order, and the sources among them that aren't files. Relative ones are from `root`.
export function findLocal(body: string, root: string): { images: LocalImage[]; missing: string[] } {
  const skipped = [...body.matchAll(SKIPPED)].map((m) => [m.index!, m.index! + m[0].length] as const);
  const kept = (at: number) => !skipped.some(([a, b]) => a <= at && at < b);
  const local = (s: string) => s && !SCHEME.test(s) && !s.startsWith("#");
  const images: LocalImage[] = [];
  for (const m of body.matchAll(MARKDOWN)) {
    const source = (m.groups!.angled ?? m.groups!.bare)!;
    if (kept(m.index!) && local(source)) images.push({ start: m.index!, end: m.index! + m[0].length, alt: m.groups!.alt ?? "", source, path: resolve(source, root), markdown: true });
  }
  for (const m of body.matchAll(HTML)) {
    const source = m.groups!.src!.trim();
    if (!kept(m.index!) || !local(source)) continue;
    const start = m.index! + m[0].indexOf(m.groups!.src!, m[0].indexOf("src"));
    images.push({ start, end: start + m.groups!.src!.length, alt: m[0].match(HTML_ALT)?.[2] ?? "", source, path: resolve(unescape(source), root), markdown: false });
  }
  images.sort((a, b) => a.start - b.start);
  const missing = [...new Set(images.filter((i) => !isFile(i.path)).map((i) => i.source))];
  return { images, missing };
}

// `body` with each image pointing at its uploaded copy (`urls`, by file path). A Markdown image becomes an `<img>`, as
// GitHub itself writes them; an `<img>` keeps its other attributes and gets the new src.
export function replaceImages(body: string, images: LocalImage[], urls: Record<string, string>): string {
  for (const i of [...images].sort((a, b) => b.start - a.start)) {
    const url = urls[i.path];
    if (!url) continue;
    body = body.slice(0, i.start) + (i.markdown ? `<img alt="${escape(i.alt)}" src="${url}">` : url) + body.slice(i.end);
  }
  return body;
}
