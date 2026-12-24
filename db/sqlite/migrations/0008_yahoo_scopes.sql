-- v6 scope results are kept apart from the v5 Yahoo run summary so one group
-- can report each required range independently.
CREATE TABLE yahoo_scope_groups (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE yahoo_scope_results (
  group_id        TEXT NOT NULL REFERENCES yahoo_scope_groups(id) ON DELETE CASCADE,
  run_id          TEXT NOT NULL UNIQUE,
  kind            TEXT NOT NULL CHECK (kind IN ('symbol','market','universe','screen','search','industry','sector','probe')),
  key             TEXT NOT NULL,
  manifest_json   TEXT NOT NULL,
  frozen_version  TEXT NOT NULL,
  from_ts         INTEGER,
  to_ts           INTEGER,
  outputs_json    TEXT NOT NULL,
  required        INTEGER NOT NULL CHECK (required IN (0,1)),
  status          TEXT NOT NULL CHECK (status IN ('complete','limited','paused','failed')),
  reasons_json    TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (group_id, run_id)
);
CREATE INDEX yahoo_scope_group_status ON yahoo_scope_results(group_id, status);
