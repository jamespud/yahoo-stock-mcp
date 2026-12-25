CREATE TABLE yahoo_budget_attempts (
  attempt_id     TEXT PRIMARY KEY,
  work_key       TEXT NOT NULL,
  generation     INTEGER NOT NULL,
  run_id         TEXT NOT NULL,
  host           TEXT NOT NULL,
  attempt_day    TEXT NOT NULL,
  requests       INTEGER NOT NULL CHECK (requests >= 0),
  bytes          INTEGER NOT NULL CHECK (bytes >= 0),
  stored_bytes   INTEGER NOT NULL CHECK (stored_bytes >= 0),
  received_bytes INTEGER NOT NULL CHECK (received_bytes >= 0),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX yahoo_budget_run_day ON yahoo_budget_attempts(run_id, attempt_day);
