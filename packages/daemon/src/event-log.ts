// Appends to the db's event log and tells live subscribers (SSE) about new events.
//
// Subscribers are told from a microtask that reads what was committed, so an event appended inside a transaction
// that rolls back is never sent, and events are always sent in seq order.
import { Emitter, type FactoryEvent, type NewEvent } from "@factory/core";
import type { Db } from "@factory/db";

export function createEventLog(db: Db) {
  const emitter = new Emitter<{ event: FactoryEvent }>();
  let sent = db.events.lastSeq();
  let scheduled = false;

  function flush(): void {
    scheduled = false;
    for (;;) {
      const batch = db.events.after(sent, { limit: 500 });
      if (!batch.length) return;
      for (const e of batch) {
        sent = e.seq;
        emitter.emit("event", e);
      }
    }
  }

  return {
    // Returns null when the external id was already logged.
    append(e: NewEvent): FactoryEvent | null {
      const event = db.events.append(e);
      if (event && !scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
      return event;
    },
    subscribe: (fn: (e: FactoryEvent) => void) => emitter.on("event", fn),
  };
}

export type EventLog = ReturnType<typeof createEventLog>;
