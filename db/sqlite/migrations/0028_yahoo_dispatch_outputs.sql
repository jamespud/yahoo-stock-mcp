-- A time slice can end after acquisition but before publication.
CREATE TABLE yahoo_output_jobs (
  request_id TEXT PRIMARY KEY,
  input_id TEXT NOT NULL REFERENCES yahoo_inputs(id),
  job_id TEXT NOT NULL UNIQUE,
  archive_json TEXT NOT NULL
);
CREATE TABLE yahoo_stock_refresh (
  run_id TEXT PRIMARY KEY REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  full_sync INTEGER NOT NULL,
  intraday TEXT,
  result_json TEXT
);
CREATE TABLE yahoo_market_sessions (
  market TEXT NOT NULL,
  opens INTEGER NOT NULL,
  closes INTEGER NOT NULL CHECK(closes > opens),
  observed_at INTEGER NOT NULL,
  version TEXT NOT NULL,
  PRIMARY KEY(market, opens)
);
ALTER TABLE yahoo_schedules ADD COLUMN triggers_json TEXT;
