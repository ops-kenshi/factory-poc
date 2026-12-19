// A card's comments with their images, and an image's bytes, against a fake ClickUp.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect } from "@factory/clickup";
import type { CardComment, CardDetail, Project } from "@factory/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commentImages, commentLines } from "./comment-routes.ts";
import { isNeedsInfoComment } from "./stages.ts";
import { type Daemon, startDaemon } from "./daemon.ts";

const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
let downloads: string[];
const fakeFetch = async (url: string) => {
  const u = new URL(url);
  if (u.pathname.endsWith("/task/a/comment"))
    return Response.json({
      comments: [
        { id: "1", comment_text: "older", user: { username: "Dana" }, date: "1" },
        {
          id: "2",
          comment_text: "see shot.png",
          user: { username: "Sam" },
          date: "2",
          comment: [
            { text: "see " },
            { type: "image", image: { name: "shot%20one.png", url: "https://app.clickup.com/t1/att9/shot.png" } },
            { type: "image", image: { name: "gone.png", url: "https://app.clickup.com/t1/att7/gone.png" } },
          ],
        },
      ],
    });
  if (u.pathname.endsWith("/task/a"))
    return Response.json({
      id: "a",
      markdown_description: "See ![shot](https://t1.p.clickup-attachments.com/t1/att9/shot.png)",
      list: { id: "L1", name: "Backlog" },
      attachments: [
        { title: "shot.png", url: "https://t1.p.clickup-attachments.com/t1/att9/shot.png", extension: "png" },
        { title: "notes.pdf", url: "https://t1.p.clickup-attachments.com/t1/att5/notes.pdf", extension: "pdf" },
        { title: "page.png", url: "https://t1.p.clickup-attachments.com/t1/att6/page.png", extension: "png" },
      ],
    });
  return new Response("not found", { status: 404 });
};
const download = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  downloads.push(url);
  if (url.endsWith("/att9/shot.png")) return new Response(PNG, { headers: { "content-type": "image/png" } });
  return new Response("<html>", { headers: { "content-type": "text/html" } });
}) as typeof fetch;

let home: string;
let daemon: Daemon;
let project: Project;
const api = (path: string, init: RequestInit = {}) =>
  daemon.fetch(new Request(`http://factory.test${path}`, { ...init, headers: { authorization: `Bearer ${daemon.secret}`, "content-type": "application/json" } }));

beforeEach(async () => {
  downloads = [];
  home = mkdtempSync(join(tmpdir(), "factory-comments-"));
  daemon = startDaemon(
    { home, port: 0, tokenSource: "cards-keychain", syncOverlapMs: 0 },
    { clickup: async () => connect("pk_test", fakeFetch as never), listen: false, loop: false, download },
  );
  project = (await (await api("/projects", { method: "POST", body: JSON.stringify({ name: "atlas", repoPath: home }) })).json()) as Project;
  daemon.db.cards.upsert(project.id, { id: "a", custom_id: null, name: "A", url: "u", list: { id: "L1" }, status: { status: "to do" }, date_updated: "1" } as never);
});
afterEach(() => {
  daemon.stop();
  rmSync(home, { recursive: true, force: true });
});

test("a comment's images come from its rich content, keyed by the card's attachment that downloads", async () => {
  const list = (await (await api(`/projects/${project.id}/cards/a/comments`)).json()) as CardComment[];
  expect(list.map((c) => c.id)).toEqual(["2", "1"]);
  expect(list[0]!.images).toEqual([
    { key: "att9", name: "shot one.png" },
    // No attachment on the card for it: shown by name only.
    { key: null, name: "gone.png" },
  ]);
  expect(list[1]!.images).toEqual([]);
});

test("an image's bytes are served from the card's attachment, once, and only an image", async () => {
  const res = await api(`/projects/${project.id}/cards/a/images/att9`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  await api(`/projects/${project.id}/cards/a/images/att9`);
  expect(downloads).toHaveLength(1);
  // Not an image attachment of the card.
  expect((await api(`/projects/${project.id}/cards/a/images/att5`)).status).toBe(404);
  // A link that comes back as a page, not an image.
  expect((await api(`/projects/${project.id}/cards/a/images/att6`)).status).toBe(502);
  expect((await api(`/projects/${project.id}/cards/zz/images/att9`)).status).toBe(404);
});

test("a card's detail is read from ClickUp: its description and its image attachments", async () => {
  const res = await api(`/projects/${project.id}/cards/a/detail`);
  expect(res.status).toBe(200);
  const d = (await res.json()) as CardDetail;
  expect(d.markdown).toBe("See ![shot](https://t1.p.clickup-attachments.com/t1/att9/shot.png)");
  expect(d.list).toBe("Backlog");
  expect(d.images).toEqual(["att9", "att6"]);
  expect((await api(`/projects/${project.id}/cards/zz/detail`)).status).toBe(404);
});

test("blocks that aren't images, or aren't shaped as expected, give no images", () => {
  expect(commentImages(undefined)).toEqual([]);
  expect(commentImages([{ text: "hi" }, { type: "image" }, { type: "image", image: { url: 5 } }, null])).toEqual([]);
});

test("a comment's rich text becomes lines with their formatting", () => {
  const lines = commentLines([
    { text: "Title" },
    { text: "\n", attributes: { header: 2 } },
    { text: "Use " },
    { text: "this", attributes: { bold: true, italic: true } },
    { text: " and " },
    { text: "x()", attributes: { code: true } },
    { text: " see " },
    { text: "docs", attributes: { link: "https://example.com" } },
    { text: "\n" },
    { text: "one" },
    { text: "\n", attributes: { list: { list: "ordered" } } },
    { text: "nested" },
    { text: "\n", attributes: { list: { list: "bullet" }, indent: 1 } },
    { text: "quoted\nlines" },
    { text: "\n", attributes: { blockquote: true } },
    { type: "image", image: { url: "https://x/t1/a/b.png" } },
    { text: "\n" },
  ]);
  expect(lines).toEqual([
    { spans: [{ text: "Title" }], header: 2 },
    {
      spans: [
        { text: "Use " },
        { text: "this", bold: true, italic: true },
        { text: " and " },
        { text: "x()", code: true },
        { text: " see " },
        { text: "docs", link: "https://example.com" },
      ],
    },
    { spans: [{ text: "one" }], list: "ordered" },
    { spans: [{ text: "nested" }], list: "bullet", indent: 1 },
    // A "\n" inside a block ends a line too; the line's own attributes come with the last one.
    { spans: [{ text: "quoted" }] },
    { spans: [{ text: "lines" }], quote: true },
  ]);
  expect(commentLines(undefined)).toEqual([]);
});

test("factory's needs-info comment is known by its parts, however ClickUp writes its list", () => {
  const text = "[factory] This card needs more information before factory can work on it:\n• Which page?\n• Which browser?\nAdd it to the card…";
  expect(isNeedsInfoComment(text, ["Which page?", "Which browser?"])).toBe(true);
  expect(isNeedsInfoComment(text, ["Which page?", "Which OS?"])).toBe(false);
  expect(isNeedsInfoComment("Which page? Which browser?", ["Which page?"])).toBe(false);
});
