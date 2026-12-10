// ClickUp intake for one project: the fork's poller reads every card of the folder changed since the cursor, and each
// new or newer card is stored and logged as `card.upserted`. Stands in for webhooks until there are some.
//
// The daemon calls the poller's tick() on its own timer (instead of its start() loop) so a failed sync is recorded
// in sync_state and a "sync now" never runs alongside a scheduled one.
import { type ClickUp, createPoller } from "@factory/clickup";
import type { SyncResult } from "@factory/core";
import type { Db } from "@factory/db";
import type { EventLog } from "./event-log.ts";

export const SOURCE = "clickup";
// When the last full sync finished. A full sync fetches every card of the folder, so the ones it doesn't see (deleted,
// or moved out) are marked gone: the incremental `date_updated_gt` sync never sees them leave.
export const FULL_SOURCE = "clickup:full";
export const FULL_SYNC_MS = 6 * 60 * 60_000;

export interface IntakeOptions {
  db: Db;
  log: EventLog;
  projectId: string;
  clickup: () => Promise<ClickUp>;
  overlapMs: number;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createIntake(o: IntakeOptions) {
  const { db, log, projectId } = o;
  let running: Promise<SyncResult> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = true;

  async function run(): Promise<SyncResult> {
    const settings = db.settings.get(projectId);
    db.sync.started(projectId, SOURCE);
    try {
      const { folderId, listIds: override } = settings.clickup;
      if (!folderId && !override.length) throw new Error("No ClickUp folder is set for this project");
      const cu = await o.clickup();
      const listIds = override.length ? override : await cu.api.getListIds(folderId);
      const cursor = db.sync.get(projectId, SOURCE).cursorMs;
      const lastFull = db.sync.get(projectId, FULL_SOURCE).lastFinishedAt;
      const full = !cursor || !lastFull || Date.now() - lastFull >= FULL_SYNC_MS;
      const batch = await createPoller({
        api: cu.api,
        listIds,
        select: { by: "all" },
        since: () => (full || !cursor ? undefined : cursor - o.overlapMs),
        intervalMs: 0,
      }).tick();

      let changed = 0;
      db.tx(() => {
        for (const task of batch.tasks) {
          const result = db.cards.upsert(projectId, task);
          if (result === "unchanged") continue;
          changed++;
          log.append({
            kind: "card.upserted",
            source: SOURCE,
            projectId,
            cardId: task.id,
            externalId: `clickup:${task.id}:${task.date_updated ?? 0}`,
            payload: { change: result, name: task.name, status: task.status?.status ?? null },
          });
        }
        let gone = 0;
        if (full) {
          for (const cardId of db.cards.markGone(projectId, batch.tasks.map((t) => t.id))) {
            gone++;
            log.append({ kind: "card.gone", source: SOURCE, projectId, cardId });
          }
          db.sync.finished(projectId, FULL_SOURCE, null);
        }
        db.sync.finished(projectId, SOURCE, batch.maxDateUpdated ?? null);
        log.append({ kind: "sync.finished", source: SOURCE, projectId, payload: { fetched: batch.tasks.length, changed, full, gone } });
      });
      return { fetched: batch.tasks.length, changed, cursorMs: db.sync.get(projectId, SOURCE).cursorMs };
    } catch (err) {
      const error = message(err);
      // Logged once per distinct error, so a long outage doesn't fill the log.
      const before = db.sync.get(projectId, SOURCE).lastError;
      db.sync.failed(projectId, SOURCE, error);
      if (before !== error) log.append({ kind: "sync.failed", source: SOURCE, projectId, payload: { error } });
      throw err;
    }
  }

  // Syncs now, or joins the sync already running.
  function sync(): Promise<SyncResult> {
    running ??= run().finally(() => {
      running = null;
    });
    return running;
  }

  function schedule(): void {
    clearTimeout(timer);
    if (stopped) return;
    const minutes = db.settings.get(projectId).sync.intervalMinutes;
    timer = setTimeout(tick, minutes * 60_000);
  }

  async function tick(): Promise<void> {
    try {
      await sync();
    } catch (err) {
      console.error(`[intake ${projectId}] ${message(err)}`);
    }
    schedule();
  }

  return {
    sync,
    // Syncs once now, then every sync.intervalMinutes.
    start(): void {
      if (!stopped) return;
      stopped = false;
      void tick();
    },
    stop(): void {
      stopped = true;
      clearTimeout(timer);
    },
    // After a settings change: picks up the new interval.
    reschedule: schedule,
  };
}

export type Intake = ReturnType<typeof createIntake>;
