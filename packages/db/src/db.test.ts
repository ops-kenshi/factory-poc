import { afterEach, describe, expect, test } from "bun:test";
import { defaultSettings } from "@factory/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CardInput, MIGRATIONS, openDb } from "./index.ts";

const open = () => openDb(":memory:");
const task = (id: string, updated: number, status = "to do"): CardInput => ({
  id,
  name: `Card ${id}`,
  url: `https://app.clickup.com/t/${id}`,
  list: { id: "L1" },
  status: { status, type: "open" },
  date_updated: String(updated),
});

describe("migrations", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

  test("run once and record the version", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-db-"));
    dirs.push(dir);
    const path = join(dir, "factory.db");
    openDb(path).close();
    const db = openDb(path);
    expect(db.sqlite.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(MIGRATIONS.length);
    db.close();
  });

  test("9 takes the run it continued off a continued run's cost, only when that one started its conversation", () => {
    const db = open();
    const q = (sql: string) => db.sqlite.run(sql);
    q("PRAGMA foreign_keys = OFF");
    const run = (id: string, cost: number | null, from: string | null, forked = 0) =>
      q(`INSERT INTO runs (id, job_id, attempt, outcome, dir, started_at, cost_usd, continues_run, forked) VALUES ('${id}', 'j', 1, 'succeeded', '/d', 0, ${cost}, ${from ? `'${from}'` : "NULL"}, ${forked})`);
    run("plan", 0.454161, null);
    run("dev", 0.7593994, "plan");
    run("retry", 0.9, "dev"); // continues a continued run: left alone
    run("fork", 0.5, "plan", 1); // a copy: left alone
    db.sqlite.run(MIGRATIONS[8]!);
    const cost = (id: string) => db.sqlite.query<{ c: number }, [string]>("SELECT cost_usd c FROM runs WHERE id = ?").get(id)!.c;
    expect(cost("dev")).toBeCloseTo(0.3052384, 7);
    expect([cost("plan"), cost("retry"), cost("fork")]).toEqual([0.454161, 0.9, 0.5]);
  });
});

describe("cards", () => {
  test("store new or newer cards only", () => {
    const db = open();
    const p = db.projects.create({ name: "atlas", repoPath: "/tmp/atlas" });
    expect(db.cards.upsert(p.id, task("a", 100))).toBe("inserted");
    expect(db.cards.upsert(p.id, task("a", 100))).toBe("unchanged");
    expect(db.cards.upsert(p.id, task("a", 90, "done"))).toBe("unchanged");
    // Only the status moved.
    expect(db.cards.upsert(p.id, task("a", 200, "ready for ai"))).toBe("status");
    expect(db.cards.upsert(p.id, { ...task("a", 300, "ready for ai"), name: "Card a, renamed" })).toBe("updated");
    expect(db.cards.get(p.id, "a")).toMatchObject({ status: "ready for ai", dateUpdated: 300, goneAt: null });
    expect(db.cards.list(p.id, { status: "READY FOR AI" }).map((c) => c.id)).toEqual(["a"]);
  });
});

describe("events", () => {
  test("append in seq order and drop repeated external ids", () => {
    const db = open();
    const a = db.events.append({ kind: "card.upserted", source: "clickup", externalId: "clickup:a:1", payload: { x: 1 } });
    const dup = db.events.append({ kind: "card.upserted", source: "clickup", externalId: "clickup:a:1" });
    const b = db.events.append({ kind: "sync.finished", source: "clickup" });
    expect(dup).toBeNull();
    expect(a!.seq).toBeLessThan(b!.seq);
    expect(db.events.after(0).map((e) => e.kind)).toEqual(["card.upserted", "sync.finished"]);
    expect(db.events.after(a!.seq)[0]!.payload).toEqual({});
    expect(db.events.after(0)[0]!.payload).toEqual({ x: 1 });
    expect(db.events.lastSeq()).toBe(b!.seq);
  });
});

describe("settings", () => {
  test("default when unset, and report only changed sections", () => {
    const db = open();
    const p = db.projects.create({ name: "atlas", repoPath: "/tmp/atlas" });
    expect(db.settings.get(p.id)).toEqual(defaultSettings());
    const next = { ...defaultSettings(), sync: { intervalMinutes: 2 } };
    expect(db.settings.put(p.id, next)).toEqual(["sync"]);
    expect(db.settings.put(p.id, next)).toEqual([]);
    expect(db.settings.get(p.id).sync.intervalMinutes).toBe(2);
  });
});

describe("sync state", () => {
  test("the cursor only moves forward until reset", () => {
    const db = open();
    const p = db.projects.create({ name: "atlas", repoPath: "/tmp/atlas" });
    db.sync.finished(p.id, "clickup", 500);
    db.sync.finished(p.id, "clickup", 300);
    db.sync.finished(p.id, "clickup", null);
    expect(db.sync.get(p.id, "clickup").cursorMs).toBe(500);
    db.sync.failed(p.id, "clickup", "boom");
    expect(db.sync.get(p.id, "clickup").lastError).toBe("boom");
    db.sync.reset(p.id, "clickup");
    expect(db.sync.get(p.id, "clickup").cursorMs).toBeNull();
  });
});
