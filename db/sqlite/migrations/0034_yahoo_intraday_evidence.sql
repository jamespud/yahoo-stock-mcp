-- Latest native candidates, including withheld bars. Historical evidence stays
-- in the immutable chart objects. Never infer provenance for legacy prices.
CREATE TABLE yahoo_intraday_evidence (
  instrument_id INTEGER NOT NULL REFERENCES instruments(id) ON DELETE CASCADE,
  bar_interval TEXT NOT NULL CHECK (bar_interval IN ('1m','5m')),
  ts TEXT NOT NULL,
  run_id TEXT NOT NULL,
  capture_id TEXT NOT NULL,
  observed_ms INTEGER NOT NULL,
  currency TEXT NOT NULL,
  exchange TEXT NOT NULL,
  eligible INTEGER NOT NULL,
  ohlcv TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('unconfirmed','consistent','disputed','conflict')),
  checked_ms INTEGER NOT NULL,
  differences TEXT,
  PRIMARY KEY (instrument_id,bar_interval,ts),
  FOREIGN KEY (run_id,capture_id) REFERENCES yahoo_captures(run_id,id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX yahoo_intraday_capture ON yahoo_intraday_evidence(run_id,capture_id);
