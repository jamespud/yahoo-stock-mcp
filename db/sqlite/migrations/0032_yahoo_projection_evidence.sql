-- Compact sync and archive replay share the same price tables.
ALTER TABLE daily_bars ADD COLUMN yahoo_observed_at_ms INTEGER;
ALTER TABLE intraday_bars ADD COLUMN yahoo_observed_at_ms INTEGER;
ALTER TABLE sync_state ADD COLUMN yahoo_quote_json TEXT;
-- A full snapshot must fence off older expiries even when it contained no legs.
ALTER TABLE instruments ADD COLUMN yahoo_options_snapshot_ms INTEGER;

-- Canonical UTC seconds match compact writes, bounded queries and local Quant.
-- Prefer an existing compact row if both spellings of the same instant exist.
UPDATE OR IGNORE intraday_bars SET ts = datetime(ts)
WHERE source='yahoo' AND ts LIKE '%T%Z' AND datetime(ts) IS NOT NULL;
DELETE FROM intraday_bars AS old WHERE old.source='yahoo' AND old.ts LIKE '%T%Z'
  AND EXISTS (SELECT 1 FROM intraday_bars AS canonical
    WHERE canonical.instrument_id=old.instrument_id AND canonical.bar_interval=old.bar_interval
      AND canonical.ts=datetime(old.ts) AND canonical.source='yahoo');

-- Comparison spans provider paths, while entity_key retains the exact identity.
ALTER TABLE yahoo_versions ADD COLUMN comparison_key TEXT;
ALTER TABLE yahoo_versions ADD COLUMN comparison_currency TEXT;
CREATE INDEX yahoo_version_comparison ON yahoo_versions(comparison_key,run_id,observed_at)
  WHERE comparison_key IS NOT NULL;

-- Link a projection to the precise observation that authorized it and the
-- standard statement to the winning projection. No inference from equal values.
ALTER TABLE yahoo_versions ADD COLUMN evidence_id TEXT;
CREATE INDEX yahoo_version_evidence ON yahoo_versions(evidence_id) WHERE evidence_id IS NOT NULL;
ALTER TABLE financial_statements ADD COLUMN yahoo_version_id TEXT;
CREATE INDEX yahoo_statement_projection ON financial_statements(yahoo_version_id) WHERE yahoo_version_id IS NOT NULL;
