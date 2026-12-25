-- No acquisition work is allocated until the optional runtime is ready.
CREATE TABLE yahoo_preflights (
  id TEXT PRIMARY KEY,
  manifest_json TEXT NOT NULL,
  request_id TEXT UNIQUE
);
ALTER TABLE yahoo_runs ADD COLUMN calendar_json TEXT;
