// A card's comments, read from ClickUp when the TUI opens the card (the TUI never talks to ClickUp itself).
//   GET   /projects/:id/cards/:card/comments   newest first
import type { ClickUp } from "@factory/clickup";
import type { CardComment } from "@factory/core";
import type { Db } from "@factory/db";
import { HttpError, json, type RouteFn } from "./server.ts";

export function commentRoutes(route: RouteFn, o: { db: Db; clickup: () => Promise<ClickUp> }): void {
  route("GET", "/projects/:id/cards/:card/comments", async ({ params }) => {
    const p = o.db.projects.get(params.id!);
    if (!p) throw new HttpError(404, "No such project");
    if (!o.db.cards.get(p.id, params.card!)) throw new HttpError(404, "No such card");
    let comments;
    try {
      comments = await (await o.clickup()).api.getComments(params.card!);
    } catch (err) {
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
    const out: CardComment[] = comments
      .map((c) => ({ id: String(c.id), author: c.user?.username ?? "someone", text: c.comment_text ?? "", date: Number(c.date) || 0 }))
      .sort((a, b) => b.date - a.date);
    return json(out);
  });
}
