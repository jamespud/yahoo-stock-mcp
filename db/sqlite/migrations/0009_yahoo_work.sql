-- Work is identified by canonical request plus scope metadata so unrelated runs
-- can share one result without confusing different snapshots.
CREATE TABLE yahoo_works (
  work_key    TEXT PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  task_key    TEXT NOT NULL,
  dataset     TEXT NOT NULL,
  scope_key   TEXT NOT NULL,
  variant     TEXT NOT NULL,
  host        TEXT NOT NULL,
  path        TEXT NOT NULL,
  query_json  TEXT NOT NULL,
  body_text   TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX yahoo_work_task ON yahoo_works(task_key);

CREATE TABLE yahoo_work_claims (
  work_key    TEXT NOT NULL REFERENCES yahoo_works(work_key) ON DELETE CASCADE,
  generation  INTEGER NOT NULL CHECK (generation > 0),
  owner       TEXT NOT NULL,
  run_id      TEXT NOT NULL,
  expires_at  INTEGER NOT NULL CHECK (expires_at > 0),
  claimed_at  INTEGER NOT NULL CHECK (claimed_at > 0),
  released_at INTEGER,
  PRIMARY KEY (work_key, generation)
);

CREATE TABLE yahoo_work_captures (
  work_key         TEXT PRIMARY KEY REFERENCES yahoo_works(work_key) ON DELETE CASCADE,
  generation       INTEGER NOT NULL,
  capture_id       TEXT NOT NULL,
  digest           TEXT NOT NULL,
  byte_length      INTEGER NOT NULL CHECK (byte_length >= 0),
  body_text        TEXT,
  fetched_at       TEXT NOT NULL,
  published        INTEGER NOT NULL CHECK (published IN (0,1)),
  active_consumers INTEGER NOT NULL DEFAULT 1 CHECK (active_consumers >= 1),
  created_at       TEXT NOT NULL
);

CREATE TABLE yahoo_work_consumers (
  work_key   TEXT NOT NULL REFERENCES yahoo_works(work_key) ON DELETE CASCADE,
  run_id     TEXT NOT NULL,
  task_key   TEXT NOT NULL,
  generation INTEGER NOT NULL,
  published_at TEXT NOT NULL,
  PRIMARY KEY (work_key, run_id, task_key)
);
