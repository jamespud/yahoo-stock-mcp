-- A legacy December row could be either fiscal-year data or a quarterly forecast.
ALTER TABLE earnings RENAME TO earnings_legacy;
CREATE TABLE earnings (
  instrument_id INTEGER NOT NULL,
  report_year INTEGER NOT NULL,
  report_month INTEGER NOT NULL,
  report_date TEXT,
  eps_actual TEXT,
  eps_forecast TEXT,
  revenue_actual TEXT,
  revenue_forecast TEXT,
  source TEXT NOT NULL DEFAULT 'investing',
  period_type TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK(period_type IN ('UNKNOWN','ANNUAL','QUARTERLY')),
  UNIQUE(instrument_id, report_year, report_month, source, period_type)
);
INSERT INTO earnings SELECT *, 'UNKNOWN' FROM earnings_legacy;
DROP TABLE earnings_legacy;

-- Append-only successful responses. Native Yahoo V6 captures remain in their own ledger.
CREATE TABLE provider_snapshots (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('investing','yahoo')),
  dataset TEXT NOT NULL,
  scope TEXT NOT NULL COLLATE NOCASE,
  observed_at INTEGER NOT NULL,
  request_json TEXT NOT NULL CHECK(json_valid(request_json)),
  response_json TEXT NOT NULL CHECK(json_valid(response_json)),
  normalized_json TEXT NOT NULL CHECK(json_valid(normalized_json))
);
CREATE INDEX provider_snapshot_history ON provider_snapshots(provider,dataset,scope,observed_at DESC,id DESC);
