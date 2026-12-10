// The running parts of each project. In M2 that is its ClickUp intake.
import type { ClickUp } from "@factory/clickup";
import type { SettingsSection, SyncResult } from "@factory/core";
import type { Db } from "@factory/db";
import type { EventLog } from "./event-log.ts";
import { createIntake, type Intake } from "./intake.ts";

export function createProjects(o: { db: Db; log: EventLog; clickup: () => Promise<ClickUp>; overlapMs: number }) {
  const intakes = new Map<string, Intake>();

  const intake = (projectId: string): Intake => {
    let i = intakes.get(projectId);
    if (!i) {
      i = createIntake({ db: o.db, log: o.log, projectId, clickup: o.clickup, overlapMs: o.overlapMs });
      intakes.set(projectId, i);
    }
    return i;
  };

  return {
    start(projectId: string): void {
      intake(projectId).start();
    },
    startAll(): void {
      for (const p of o.db.projects.list()) intake(p.id).start();
    },
    sync: (projectId: string): Promise<SyncResult> => intake(projectId).sync(),
    settingsChanged(projectId: string, sections: SettingsSection[]): void {
      if (sections.includes("clickup")) void intake(projectId).sync().catch(() => {});
      if (sections.includes("sync")) intake(projectId).reschedule();
    },
    stopAll(): void {
      for (const i of intakes.values()) i.stop();
    },
  };
}

export type Projects = ReturnType<typeof createProjects>;
