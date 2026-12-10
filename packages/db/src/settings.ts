import type { Database } from "bun:sqlite";
import { type Settings, type SettingsSection, settingsSchema } from "@factory/core";

export function settingsRepo(sqlite: Database) {
  return {
    // The project's settings, with defaults for anything not stored. Unknown stored sections are ignored.
    get(projectId: string): Settings {
      const rows = sqlite
        .query<{ key: string; value_json: string }, [string]>("SELECT key, value_json FROM settings WHERE project_id = ?")
        .all(projectId);
      const known = new Set(Object.keys(settingsSchema.shape));
      const raw = Object.fromEntries(rows.filter((r) => known.has(r.key)).map((r) => [r.key, JSON.parse(r.value_json)]));
      return settingsSchema.parse(raw);
    },

    // Stores whole sections. Returns the sections whose value changed.
    put(projectId: string, settings: Settings, now = Date.now()): SettingsSection[] {
      const before = this.get(projectId);
      const changed = (Object.keys(settings) as SettingsSection[]).filter(
        (k) => JSON.stringify(before[k]) !== JSON.stringify(settings[k]),
      );
      const upsert = sqlite.query(
        `INSERT INTO settings(project_id, key, value_json, updated_at) VALUES ($project_id, $key, $value_json, $now)
         ON CONFLICT(project_id, key) DO UPDATE SET value_json = $value_json, updated_at = $now`,
      );
      for (const key of changed) {
        upsert.run({ project_id: projectId, key, value_json: JSON.stringify(settings[key]), now });
      }
      return changed;
    },
  };
}
