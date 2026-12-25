-- A projection's wall clock does not tell us when the contract was observed.
ALTER TABLE options ADD COLUMN yahoo_observed_at_ms INTEGER;

-- Written in the same transaction as each successful non-financial projection.
-- Statements deliberately recheck quality evidence even on a command resume.
CREATE TABLE yahoo_projection_receipts (
  run_id TEXT NOT NULL,
  capture_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  instrument_id INTEGER NOT NULL REFERENCES instruments(id) ON DELETE CASCADE,
  PRIMARY KEY (run_id, capture_id),
  FOREIGN KEY (run_id, capture_id) REFERENCES yahoo_captures(run_id, id) ON DELETE CASCADE
);
