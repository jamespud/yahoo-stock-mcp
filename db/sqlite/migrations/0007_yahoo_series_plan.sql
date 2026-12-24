-- Immutable initial extension-key eligibility, independent of task batching.
-- Newly discovered keys are recorded by yahoo_field_registry.origin.
CREATE TABLE yahoo_series_plan (
  run_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  series_key TEXT NOT NULL,
  PRIMARY KEY (run_id, symbol, series_key),
  FOREIGN KEY (run_id,series_key) REFERENCES yahoo_field_registry(run_id,series_key) ON DELETE CASCADE
) WITHOUT ROWID;
