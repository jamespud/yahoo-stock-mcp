-- Shared work is scoped to one frozen snapshot and canonical request identity.
ALTER TABLE yahoo_runs ADD COLUMN work_snapshot TEXT;
ALTER TABLE yahoo_inputs ADD COLUMN members_json TEXT NOT NULL DEFAULT '[]';

-- Budget attempts retain the market dimension for daily/global accounting.
ALTER TABLE yahoo_budget_attempts ADD COLUMN market TEXT NOT NULL DEFAULT 'GLOBAL';
CREATE TABLE yahoo_budget_limits (
  scope        TEXT PRIMARY KEY,
  max_requests INTEGER CHECK (max_requests IS NULL OR max_requests >= 0),
  max_bytes    INTEGER CHECK (max_bytes IS NULL OR max_bytes >= 0),
  updated_at   TEXT NOT NULL
);

-- HTTP 429 is isolated by host so another Yahoo host can continue.
CREATE TABLE yahoo_host_retry_at (
  host        TEXT PRIMARY KEY,
  retry_at_ms INTEGER NOT NULL CHECK (retry_at_ms >= 0)
);

-- Preserve parsed screener rule and equivalence evidence with the response.
CREATE TABLE yahoo_screen_evidence (
  run_id           TEXT NOT NULL,
  task_key         TEXT NOT NULL,
  source           TEXT NOT NULL,
  source_version   TEXT NOT NULL,
  rule_json        TEXT,
  sort_field       TEXT,
  sort_type        TEXT,
  quote_type       TEXT,
  rule_equivalent  INTEGER CHECK (rule_equivalent IN (0,1)),
  sort_equivalent  INTEGER CHECK (sort_equivalent IN (0,1)),
  created_at       TEXT NOT NULL,
  PRIMARY KEY (run_id, task_key),
  FOREIGN KEY (run_id, task_key) REFERENCES yahoo_tasks(run_id, task_key) ON DELETE CASCADE
);

-- Scheduler audit columns: the durable queue remains in yahoo_tasks/yahoo_works.
ALTER TABLE yahoo_scheduler_state ADD COLUMN last_job_id TEXT;
ALTER TABLE yahoo_scheduler_state ADD COLUMN last_market TEXT;
ALTER TABLE yahoo_scheduler_state ADD COLUMN last_layer INTEGER;
ALTER TABLE yahoo_scheduler_state ADD COLUMN last_priority INTEGER;
ALTER TABLE yahoo_scheduler_state ADD COLUMN last_due_at INTEGER;
ALTER TABLE yahoo_scheduler_state ADD COLUMN last_until INTEGER;
ALTER TABLE yahoo_scheduler_state ADD COLUMN last_calendar_version TEXT;
