import { describe, expect, test } from "bun:test";
import { query } from "task-clickup/src/lib.ts";
import { cleanToken } from "./auth.ts";
import { mergeStatuses, sortStatuses } from "./hierarchy.ts";
import { connect } from "./index.ts";

describe("query (fork)", () => {
  test("skips undefined, repeats arrays as key[]=, encodes values", () => {
    expect(query({ a: 1, b: undefined, statuses: ["ready for ai", "done"], closed: false })).toBe(
      "?a=1&statuses[]=ready%20for%20ai&statuses[]=done&closed=false",
    );
    expect(query({})).toBe("");
  });
});

describe("mergeStatuses", () => {
  test("keeps one list's order", () => {
    const r = mergeStatuses([{ id: "L1", statuses: [{ status: "to do" }, { status: "doing" }, { status: "done" }] }]);
    expect(r.map((s) => s.status)).toEqual(["to do", "doing", "done"]);
  });

  test("slots a later list's new status after its predecessor and tracks which lists have it", () => {
    const r = mergeStatuses([
      { id: "L1", statuses: [{ status: "to do" }, { status: "doing" }, { status: "done" }] },
      { id: "L2", statuses: [{ status: "To Do" }, { status: "ready for ai" }, { status: "done" }] },
    ]);
    expect(r.map((s) => s.status)).toEqual(["to do", "ready for ai", "doing", "done"]);
    expect(r.find((s) => s.status === "to do")!.lists).toEqual(["L1", "L2"]);
    expect(r.find((s) => s.status === "doing")!.lists).toEqual(["L1"]);
  });

  test("sortStatuses orders by orderindex", () => {
    expect(sortStatuses([{ status: "b", orderindex: 2 }, { status: "a", orderindex: 0 }]).map((s) => s.status)).toEqual(["a", "b"]);
  });
});

describe("folderStatuses", () => {
  test("reads each list of the folder and flags mismatched lists", async () => {
    const fake = async (url: string) => {
      const path = url.replace("https://api.clickup.com/api/v2", "");
      if (path === "/folder/F1") return Response.json({ id: "F1", name: "Sprint", lists: [{ id: "L1", name: "A" }, { id: "L2", name: "B" }] });
      if (path === "/list/L1") return Response.json({ id: "L1", name: "A", statuses: [{ status: "open", orderindex: 0 }, { status: "closed", type: "closed", orderindex: 1 }] });
      if (path === "/list/L2") return Response.json({ id: "L2", name: "B", statuses: [{ status: "open", orderindex: 0 }] });
      return new Response("not found", { status: 404 });
    };
    const r = await connect("pk_test", fake).hierarchy.folderStatuses("F1");
    expect(r.statuses.map((s) => s.status)).toEqual(["open", "closed"]);
    expect(r.mismatched).toBe(true);
  });
});

describe("cleanToken", () => {
  test("strips whitespace and bracketed-paste markers", () => {
    expect(cleanToken("\x1b[200~pk_123\x1b[201~\n")).toBe("pk_123");
  });
});
