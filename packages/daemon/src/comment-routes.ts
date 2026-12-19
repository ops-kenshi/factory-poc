// A card's detail and comments, read from ClickUp when the TUI opens the card (the TUI never talks to ClickUp itself).
//   GET   /projects/:id/cards/:card/detail            its description, fields, subtasks, checklists and images
//   GET   /projects/:id/cards/:card/comments          newest first, each with its images
//   GET   /projects/:id/cards/:card/images/:key       an image's bytes (the card's attachment with that id)
import type { ClickUp } from "@factory/clickup";
import { attachmentKey, type CardComment, type CommentLine, type CommentSpan } from "@factory/core";
import type { Db } from "@factory/db";
import { cardDetail } from "./card-detail.ts";
import { HttpError, json, type RouteFn } from "./server.ts";

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
// Images downloaded lately, by attachment id (an attachment never changes): up to about 64 MB.
const CACHE_BYTES = 64 * 1024 * 1024;

// The images embedded in a comment's rich content (its `comment` blocks), in order. comment_text only has a
// filename for them.
export function commentImages(blocks: unknown): { key: string; name: string }[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((b) => {
    const image = b?.type === "image" ? b.image : null;
    if (!image || typeof image.url !== "string") return [];
    const name = String(image.name ?? image.title ?? "image");
    return [{ key: attachmentKey(image.url), name: safeDecode(name) }];
  });
}

// A comment's rich text (its `comment` blocks) as lines with their formatting, as cards reads it: a block's text
// carries its inline formatting; each "\n" ends a line and carries that line's (list, header, quote, code block).
// Images and other embeds are left out (images come with `images`).
export function commentLines(blocks: unknown): CommentLine[] {
  if (!Array.isArray(blocks)) return [];
  const lines: CommentLine[] = [];
  let spans: CommentSpan[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object" || typeof b.text !== "string" || (b.type && b.type !== "text" && b.type !== "tag" && b.type !== "emoticon")) continue;
    const a = (b.attributes ?? {}) as Record<string, unknown>;
    const parts = (b.text as string).split("\n");
    parts.forEach((text, i) => {
      if (i > 0) {
        lines.push({ spans, ...lineAttributes(a) });
        spans = [];
      }
      if (!text) return;
      const span: CommentSpan = { text };
      if (a.bold) span.bold = true;
      if (a.italic) span.italic = true;
      if (a.code) span.code = true;
      if (a.strike) span.strike = true;
      if (typeof a.link === "string") span.link = a.link;
      spans.push(span);
    });
  }
  if (spans.length) lines.push({ spans });
  // A trailing empty line is ClickUp's end of text, not a blank line.
  while (lines.length && !lines.at(-1)!.spans.length && !lines.at(-1)!.list) lines.pop();
  return lines;
}

function lineAttributes(a: Record<string, unknown>): Omit<CommentLine, "spans"> {
  const out: Omit<CommentLine, "spans"> = {};
  const list = (a.list as { list?: unknown } | undefined)?.list ?? a.list;
  if (list === "bullet" || list === "ordered" || list === "checked" || list === "unchecked") out.list = list;
  if (typeof a.indent === "number" && a.indent > 0) out.indent = a.indent;
  if (typeof a.header === "number") out.header = a.header;
  if (a.blockquote) out.quote = true;
  if (a["code-block"]) out.code = true;
  return out;
}

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export function commentRoutes(route: RouteFn, o: { db: Db; clickup: () => Promise<ClickUp>; download?: typeof fetch }): void {
  const cache = new Map<string, { bytes: Uint8Array; type: string }>();
  let cached = 0;
  const remember = (key: string, v: { bytes: Uint8Array; type: string }) => {
    cache.set(key, v);
    cached += v.bytes.length;
    for (const [k, old] of cache) {
      if (cached <= CACHE_BYTES || k === key) break;
      cache.delete(k);
      cached -= old.bytes.length;
    }
  };
  const card = (projectId: string, cardId: string) => {
    const p = o.db.projects.get(projectId);
    if (!p) throw new HttpError(404, "No such project");
    if (!o.db.cards.get(p.id, cardId)) throw new HttpError(404, "No such card");
    return p;
  };
  // The card's image attachments (each with a link that downloads it), by id.
  const attachments = async (cardId: string) => {
    const task = await (await o.clickup()).api.getTask(cardId);
    return new Map(
      (task.attachments ?? [])
        .filter((a) => IMAGE_EXTENSIONS.has(String(a.extension ?? "").toLowerCase()) && a.url)
        .map((a) => [attachmentKey(a.url), a.url] as const),
    );
  };
  const upstream = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
  };

  route("GET", "/projects/:id/cards/:card/detail", async ({ params }) => {
    card(params.id!, params.card!);
    return json(cardDetail(await upstream(async () => (await o.clickup()).api.getTask(params.card!))));
  });

  route("GET", "/projects/:id/cards/:card/comments", async ({ params }) => {
    card(params.id!, params.card!);
    const comments = await upstream(async () => (await o.clickup()).api.getComments(params.card!));
    const images = comments.map((c) => commentImages(c.comment));
    // Which images download: only asked when there are some.
    const files = images.some((l) => l.length) ? await upstream(() => attachments(params.card!)) : new Map<string, string>();
    const out: CardComment[] = comments
      .map((c, i) => ({
        id: String(c.id),
        author: c.user?.username ?? "someone",
        text: c.comment_text ?? "",
        date: Number(c.date) || 0,
        lines: commentLines(c.comment),
        images: images[i]!.map((m) => ({ key: files.has(m.key) ? m.key : null, name: m.name })),
      }))
      .sort((a, b) => b.date - a.date);
    return json(out);
  });

  route("GET", "/projects/:id/cards/:card/images/:key", async ({ params }) => {
    card(params.id!, params.card!);
    const key = params.key!;
    let got = cache.get(key);
    if (!got) {
      got = await upstream(async () => {
        const url = (await attachments(params.card!)).get(key);
        if (!url) throw new HttpError(404, "No such image on the card");
        const res = await (o.download ?? fetch)(url, { signal: AbortSignal.timeout(30_000) });
        const type = res.headers.get("content-type") ?? "";
        if (!res.ok) throw new HttpError(502, `The image didn't download (${res.status})`);
        // An unsigned link gets ClickUp's viewer page instead.
        if (!type.startsWith("image/")) throw new HttpError(502, `Not an image (${type || "no type"})`);
        return { bytes: new Uint8Array(await res.arrayBuffer()), type };
      });
      remember(key, got);
    }
    return new Response(got.bytes, { headers: { "content-type": got.type, "cache-control": "private, max-age=86400" } });
  });
}
