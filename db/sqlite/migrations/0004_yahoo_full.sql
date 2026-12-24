-- Full-surface Yahoo capture journal, lossless leaf index, tasks and coverage.
-- Released migrations 0001 and 0002 are immutable; all state here is additive.

CREATE TABLE yahoo_runs (
  id              TEXT PRIMARY KEY,
  manifest_json   TEXT NOT NULL,
  catalog_version TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('running','paused','success','partial','failed','cancelled')),
  started_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  finished_at     TEXT,
  max_requests    INTEGER,
  requests_used   INTEGER NOT NULL DEFAULT 0,
  max_bytes       INTEGER,
  bytes_used      INTEGER NOT NULL DEFAULT 0,
  error           TEXT
);

CREATE TABLE yahoo_tasks (
  run_id       TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  task_key     TEXT NOT NULL,
  parent_key   TEXT,
  dataset      TEXT NOT NULL,
  scope_key    TEXT NOT NULL,
  variant      TEXT NOT NULL,
  method       TEXT NOT NULL CHECK (method IN ('GET','POST')),
  host         TEXT NOT NULL,
  path         TEXT NOT NULL,
  query_json   TEXT NOT NULL,
  body_text    TEXT,
  status       TEXT NOT NULL CHECK (status IN ('pending','running','complete','restricted','limited','failed','paused','unprobed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  terminal     TEXT,
  issue        TEXT,
  dynamic      INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (run_id, task_key)
);
CREATE INDEX idx_yahoo_tasks_pending ON yahoo_tasks(run_id, status, dynamic, dataset);
CREATE INDEX idx_yahoo_tasks_parent ON yahoo_tasks(run_id, parent_key);

CREATE TABLE yahoo_captures (
  run_id          TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  id              TEXT NOT NULL,
  task_key        TEXT NOT NULL,
  dataset         TEXT NOT NULL,
  scope_key       TEXT NOT NULL,
  variant         TEXT NOT NULL,
  method          TEXT NOT NULL,
  host            TEXT NOT NULL,
  path            TEXT NOT NULL,
  query_json      TEXT NOT NULL,
  request_body    TEXT,
  fetched_at      TEXT NOT NULL,
  http_status     INTEGER NOT NULL,
  content_type    TEXT,
  byte_length     INTEGER NOT NULL,
  digest          TEXT NOT NULL,
  body_text       TEXT NOT NULL,
  redacted_paths_json TEXT NOT NULL,
  dynamic         INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  PRIMARY KEY (run_id, id)
);
CREATE INDEX idx_yahoo_captures_dataset ON yahoo_captures(run_id, dataset, scope_key, variant);
CREATE INDEX idx_yahoo_captures_digest ON yahoo_captures(digest);
CREATE INDEX idx_yahoo_captures_task ON yahoo_captures(run_id, task_key, fetched_at);

CREATE TABLE yahoo_leaves (
  run_id      TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  capture_id  TEXT NOT NULL,
  task_key    TEXT NOT NULL,
  dataset     TEXT NOT NULL,
  scope_key   TEXT NOT NULL,
  variant     TEXT NOT NULL,
  pointer     TEXT NOT NULL,
  value_type  TEXT NOT NULL CHECK (value_type IN ('null','boolean','number','string','array','object')),
  value_text  TEXT,
  PRIMARY KEY (run_id, capture_id, pointer),
  FOREIGN KEY (run_id, capture_id) REFERENCES yahoo_captures(run_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_yahoo_leaves_scope ON yahoo_leaves(run_id, dataset, scope_key, pointer);
CREATE INDEX idx_yahoo_leaves_value ON yahoo_leaves(run_id, dataset, value_text);

CREATE TABLE yahoo_coverage (
  run_id          TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  scope_key       TEXT NOT NULL,
  dataset         TEXT NOT NULL,
  variant         TEXT NOT NULL,
  status          TEXT NOT NULL,
  request_count   INTEGER NOT NULL DEFAULT 0,
  capture_count   INTEGER NOT NULL DEFAULT 0,
  bytes           INTEGER NOT NULL DEFAULT 0,
  leaf_count      INTEGER NOT NULL DEFAULT 0,
  earliest        TEXT,
  latest          TEXT,
  issues_json     TEXT NOT NULL DEFAULT '[]',
  last_success_at TEXT,
  updated_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (run_id, scope_key, dataset, variant)
);
CREATE INDEX idx_yahoo_coverage_dataset ON yahoo_coverage(run_id, dataset, status);
