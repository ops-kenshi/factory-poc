// Schema changes, in order. PRAGMA user_version holds how many have run; never edit one that has shipped, add a new
// one. Tables for works, jobs, runs and the rest arrive with the milestones that use them.
export const MIGRATIONS: string[] = [
  // 1: projects, settings, cards, sync state, the event log and its cursors.
  `
  CREATE TABLE projects(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    repo_path TEXT NOT NULL,
    repo_url TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE settings(
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(project_id, key)
  );
  CREATE TABLE cards(
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    custom_id TEXT,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    status_type TEXT,
    list_id TEXT NOT NULL,
    url TEXT NOT NULL,
    date_updated INTEGER NOT NULL,
    raw_json TEXT NOT NULL,
    markdown TEXT,
    markdown_at INTEGER,
    triage TEXT,
    triage_at INTEGER,
    gone_at INTEGER,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY(project_id, id)
  );
  CREATE INDEX cards_status ON cards(project_id, status);
  CREATE TABLE sync_state(
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    cursor_ms INTEGER,
    last_started_at INTEGER,
    last_finished_at INTEGER,
    last_error TEXT,
    PRIMARY KEY(project_id, source)
  );
  CREATE TABLE events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    project_id TEXT,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    work_id TEXT,
    job_id TEXT,
    run_id TEXT,
    card_id TEXT,
    external_id TEXT UNIQUE,
    payload_json TEXT NOT NULL DEFAULT '{}',
    at INTEGER NOT NULL
  );
  CREATE INDEX events_project ON events(project_id, seq);
  CREATE TABLE cursors(
    name TEXT PRIMARY KEY,
    seq INTEGER NOT NULL
  );
  `,
];
