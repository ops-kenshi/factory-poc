// The first entry of the knowledge store, in the user's words.
const FIRST = {
  kind: "context",
  title: "What knowledge is for",
  summary: "When deciding whether to add, keep or archive an entry.",
  body: [
    "Knowledge's point is to improve the factory's efficiency over time, not to bloat it.",
    "It is completely fine for an execution to generate no new knowledge: we can still look at the logs and histories to look up past occurrences.",
  ].join("\n\n"),
  jobs: ["learn", "prune"],
  pinned: true,
  archived: false,
};
const quoted = (v: unknown) => `'${JSON.stringify(v).replaceAll("'", "''")}'`;

// Schema changes, in order. PRAGMA user_version holds how many have run; never edit one that has shipped, add a new
// one. Tables arrive with the milestones that use them.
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
  // 2: works and their cards, revisions, jobs with their leases and runs, timers; a note for a card's triage.
  `
  CREATE TABLE works(
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    rationale TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    waiting_reason TEXT,
    branch TEXT,
    worktree_path TEXT,
    pr_url TEXT,
    current_revision INTEGER NOT NULL DEFAULT 1,
    card_changed INTEGER NOT NULL DEFAULT 0,
    created_by_run TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(project_id, number)
  );
  CREATE TABLE work_cards(
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    part TEXT,
    added_in_revision INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(work_id, card_id)
  );
  CREATE INDEX work_cards_card ON work_cards(project_id, card_id);
  CREATE TABLE revisions(
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    trigger TEXT NOT NULL,
    context_snapshot TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(work_id, number)
  );
  CREATE TABLE jobs(
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    work_id TEXT,
    stage_id TEXT,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL,
    not_before INTEGER NOT NULL DEFAULT 0,
    dedupe_key TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_by_event INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX jobs_state ON jobs(state, not_before);
  CREATE TABLE leases(
    job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    holder TEXT NOT NULL,
    heartbeat_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE runs(
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    exit_code INTEGER,
    model TEXT,
    session_id TEXT,
    tmux_session TEXT,
    dir TEXT NOT NULL,
    tokens_json TEXT,
    cost_usd REAL,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX runs_job ON runs(job_id, attempt);
  CREATE TABLE timers(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    key TEXT NOT NULL UNIQUE,
    fire_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}'
  );
  ALTER TABLE cards ADD COLUMN triage_note TEXT;
  `,
  // 3: a work's stages and what its runs leave behind (artifacts).
  `
  CREATE TABLE stages(
    id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    state TEXT NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    UNIQUE(work_id, revision, name)
  );
  CREATE TABLE artifacts(
    id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT,
    content TEXT,
    run_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX artifacts_work ON artifacts(work_id, kind, created_at);
  `,
  // 4: footprints (what factory changed on ClickUp, in order) and snapshots (points in them to restore to).
  `
  CREATE TABLE footprints(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    card_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    work_id TEXT,
    job_id TEXT,
    run_id TEXT,
    at INTEGER NOT NULL,
    undone_at INTEGER
  );
  CREATE INDEX footprints_project ON footprints(project_id, seq);
  CREATE TABLE snapshots(
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    seq INTEGER NOT NULL,
    auto INTEGER NOT NULL DEFAULT 0,
    work_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX snapshots_project ON snapshots(project_id, seq);
  `,
  // 5: which of a card's updates were factory's own. touched_at: the date_updated factory's last change to it left;
  // human_at: the date_updated of its last update that wasn't factory's. Grouping's verdict on a card holds until
  // human_at moves past it. Cards factory has already written to since they were triaged keep their verdict.
  `
  ALTER TABLE cards ADD COLUMN touched_at INTEGER;
  ALTER TABLE cards ADD COLUMN human_at INTEGER;
  UPDATE cards SET human_at = CASE
    WHEN triage_at IS NOT NULL AND triage_at < date_updated
      AND EXISTS (SELECT 1 FROM footprints f WHERE f.project_id = cards.project_id AND f.card_id = cards.id AND f.at >= cards.triage_at)
    THEN triage_at ELSE date_updated END;
  `,
  // 6: the knowledge store (docs/KNOWLEDGE.md): entries, their history, and which runs got which. It starts with one
  // entry, for the runs that write to it.
  `
  CREATE TABLE knowledge(
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('context', 'script', 'limitation')),
    content_json TEXT NOT NULL,
    created_by TEXT NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    reviewed_at INTEGER,
    CHECK (kind <> 'limitation' OR project_id IS NULL)
  );
  CREATE TABLE knowledge_changes(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    entry_id TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    before_json TEXT,
    after_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('applied', 'proposed', 'approved', 'rejected')),
    work_id TEXT,
    run_id TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX knowledge_changes_scope ON knowledge_changes(project_id, seq);
  CREATE TABLE knowledge_uses(
    entry_id TEXT NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    called INTEGER NOT NULL DEFAULT 0,
    at INTEGER NOT NULL,
    PRIMARY KEY(entry_id, run_id)
  );
  INSERT INTO knowledge(id, project_id, kind, content_json, created_by, created_at, updated_at)
    VALUES ('what-knowledge-is-for', NULL, 'context', ${quoted(FIRST)}, 'user', unixepoch() * 1000, unixepoch() * 1000);
  INSERT INTO knowledge_changes(id, entry_id, project_id, action, actor, reason, after_json, state, at)
    VALUES ('what-knowledge-is-for', 'what-knowledge-is-for', NULL, 'add', 'user', 'The first entry.', ${quoted(FIRST)}, 'applied', unixepoch() * 1000);
  `,
  // 7: which works build on which (docs/WORK_ORDERS.md "Blockers"). source: who said so, grouping or planning;
  // merged_at: when factory saw the other work's branch on the base branch.
  `
  CREATE TABLE work_deps(
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    depends_on TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    reason TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL CHECK (source IN ('grouping', 'planning')),
    merged_at INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(work_id, depends_on),
    CHECK (work_id <> depends_on)
  );
  CREATE INDEX work_deps_on ON work_deps(depends_on);
  `,
  // 8: the run whose Claude conversation a run continued, or (forked) copied (docs/WORK_ORDERS.md "Sessions").
  `
  ALTER TABLE runs ADD COLUMN continues_run TEXT;
  ALTER TABLE runs ADD COLUMN forked INTEGER NOT NULL DEFAULT 0;
  `,
  // 9: a run that continued a conversation was stored with the whole conversation's cost. Takes off what the run it
  // continued cost, where that one started its own conversation (so its cost was all of it before).
  `
  UPDATE runs SET cost_usd = MAX(0, cost_usd - (SELECT p.cost_usd FROM runs p WHERE p.id = runs.continues_run))
  WHERE continues_run IS NOT NULL AND forked = 0 AND cost_usd IS NOT NULL
    AND EXISTS (SELECT 1 FROM runs p WHERE p.id = runs.continues_run AND p.continues_run IS NULL AND p.cost_usd IS NOT NULL);
  `,
  // 10: your note for a work's next run, and whether it may stack the branches it builds on (core/works.ts Work).
  `
  ALTER TABLE works ADD COLUMN note TEXT;
  ALTER TABLE works ADD COLUMN stacks INTEGER NOT NULL DEFAULT 0;
  `,
  // 11: when factory saw a delivered work's PR merged or closed, and when it removed the work's worktree and branch
  // (docs/WORK_ORDERS.md "Cleaning up").
  `
  ALTER TABLE works ADD COLUMN pr_closed_at INTEGER;
  ALTER TABLE works ADD COLUMN pr_state TEXT;
  ALTER TABLE works ADD COLUMN cleaned_at INTEGER;
  `,
];
