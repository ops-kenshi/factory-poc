// A PR body's local images, uploaded to GitHub and swapped for their links (`![alt](~/shot.png)` in,
// `<img src="https://github.com/user-attachments/assets/…">` out). Each file's link is remembered by its content and
// repo, so a Delivery that's retried doesn't upload it again.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { findLocal, replaceImages } from "./markers.ts";
import { type BrowserDirs, uploadImages } from "./upload.ts";

export interface ImageStore extends BrowserDirs {
  // {"<host>/<owner>/<repo>:<sha256>": url}: a private repo's attachments are only visible through it.
  uploads: string;
}

export type Uploader = (pageUrl: string, files: string[], dirs: BrowserDirs) => Promise<Record<string, string>>;

const repoKey = (pageUrl: string) => {
  const u = new URL(pageUrl);
  return u.host + u.pathname.split("/").slice(0, 3).join("/");
};
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const load = (f: string): Record<string, string> => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {});

// `body` with its local images uploaded through `pageUrl` (a PR's page, or the compare page before it's opened).
// Relative paths are from `root`. A body without any costs nothing: no browser starts. Throws when an image's file
// isn't there, before anything is uploaded.
export async function resolveImages(body: string, root: string, pageUrl: string, store: ImageStore, upload: Uploader = uploadImages): Promise<string> {
  const { images, missing } = findLocal(body, root);
  if (missing.length) throw new Error(`Image not found, nothing sent: ${missing.join(", ")}`);
  if (!images.length) return body;
  const key = repoKey(pageUrl);
  const known = load(store.uploads);
  const sums = Object.fromEntries([...new Set(images.map((i) => i.path))].map((p) => [p, digest(p)]));
  const urls: Record<string, string> = {};
  for (const [p, sum] of Object.entries(sums)) if (known[`${key}:${sum}`]) urls[p] = known[`${key}:${sum}`]!;
  const todo = Object.keys(sums).filter((p) => !urls[p]);
  if (todo.length) {
    const uploaded = await upload(pageUrl, todo, store);
    Object.assign(urls, uploaded);
    const now = load(store.uploads);
    for (const [p, url] of Object.entries(uploaded)) now[`${key}:${sums[p]}`] = url;
    mkdirSync(dirname(store.uploads), { recursive: true, mode: 0o700 });
    writeFileSync(store.uploads, JSON.stringify(now, null, 2), { mode: 0o600 });
  }
  return replaceImages(body, images, urls);
}
