-- Run-scoped, append-only source evidence. Public scripts and page bodies stay ephemeral.
CREATE TABLE yahoo_template_versions (
  run_id TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  digest TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  keys_json TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (run_id, source, digest)
);
CREATE INDEX yahoo_template_digest ON yahoo_template_versions(digest);

CREATE TABLE yahoo_field_registry (
  run_id TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  series_key TEXT NOT NULL,
  period TEXT NOT NULL,
  unit TEXT NOT NULL,
  names_json TEXT NOT NULL,
  origin TEXT NOT NULL,
  PRIMARY KEY (run_id,series_key)
);
CREATE TABLE yahoo_field_mappings (
  run_id TEXT NOT NULL,
  series_key TEXT NOT NULL,
  canonical TEXT,
  ambiguous INTEGER NOT NULL,
  PRIMARY KEY (run_id,series_key),
  FOREIGN KEY (run_id,series_key) REFERENCES yahoo_field_registry(run_id,series_key) ON DELETE CASCADE
);
CREATE TABLE yahoo_field_capabilities (
  run_id TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  series_key TEXT NOT NULL,
  status TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  history_end INTEGER,
  PRIMARY KEY (run_id,symbol,series_key)
);
CREATE INDEX yahoo_field_latest ON yahoo_field_capabilities(symbol,series_key,checked_at DESC);
CREATE TABLE yahoo_observations (
  run_id TEXT NOT NULL,
  capture_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  series_key TEXT NOT NULL,
  as_of_date TEXT NOT NULL,
  event_time INTEGER,
  period TEXT NOT NULL,
  currency TEXT NOT NULL,
  basis TEXT NOT NULL,
  value REAL NOT NULL,
  identity_key TEXT NOT NULL,
  is_backfill INTEGER NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (run_id,identity_key,value),
  FOREIGN KEY (run_id,capture_id) REFERENCES yahoo_captures(run_id,id) ON DELETE CASCADE
);
CREATE INDEX yahoo_obs_lookup ON yahoo_observations(run_id,symbol,series_key,as_of_date);

-- Pre-v4 restated totals were taken from the supplemental row. Preserve the
-- exact prior text for audit and allow a verified sync to fill the value.
ALTER TABLE financial_statements ADD COLUMN unverified_yahoo_revenue TEXT;
UPDATE financial_statements
SET unverified_yahoo_revenue=value, value=NULL
WHERE source='yahoo' AND statement_type='INCOME' AND field_name='Total Revenue'
  AND value_basis='restated' AND value IS NOT NULL;
CREATE INDEX yahoo_mapping_ambiguity ON yahoo_field_mappings(series_key) WHERE ambiguous=1;
