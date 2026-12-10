// The scheduler: due timers become timer.fired events (the dispatcher decides what they mean).
import type { Db } from "@factory/db";
import type { EventLog } from "./event-log.ts";

export function fireTimers(db: Db, log: EventLog, now = Date.now()): number {
  const due = db.timers.due(now);
  for (const t of due) {
    db.tx(() => {
      db.timers.remove(t.id);
      const jobId = typeof t.payload.jobId === "string" ? t.payload.jobId : null;
      const projectId = jobId ? (db.jobs.get(jobId)?.projectId ?? null) : null;
      log.append({ kind: "timer.fired", source: "scheduler", projectId, jobId, payload: { ...t.payload, key: t.key } });
    });
  }
  return due.length;
}
