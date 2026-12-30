-- 0036 marked inferred currencies UNKNOWN. Retain the original decimal text
-- and business key independently of subsequent primary-provider replacements.
CREATE TABLE investing_statement_history AS
  SELECT f.*, i.symbol AS local_symbol, i.investing_id AS provider_id
  FROM financial_statements f LEFT JOIN instruments i ON i.id=f.instrument_id
  WHERE f.source='investing';
CREATE INDEX investing_statement_lookup ON investing_statement_history(local_symbol,period_end);

-- A tombstone survives deletion, even if SQLite later reuses the instrument ID.
CREATE TABLE provider_snapshot_bindings (
  snapshot_id INTEGER PRIMARY KEY REFERENCES provider_snapshots(id) ON DELETE CASCADE,
  instrument_id INTEGER REFERENCES instruments(id) ON DELETE SET NULL
);
CREATE INDEX provider_snapshot_owner ON provider_snapshot_bindings(instrument_id);

-- Legacy snapshots without a verifiable owner remain available for audit only.
INSERT INTO provider_snapshot_bindings
SELECT s.id, i.id FROM provider_snapshots s LEFT JOIN instruments i
  ON i.symbol=s.scope AND (
    i.id=json_extract(s.request_json,'$.instrumentId') OR
    (json_extract(s.request_json,'$.instrumentId') IS NULL
     AND i.investing_id=json_extract(s.normalized_json,'$.identity.investingId')))
WHERE s.provider='investing' AND s.dataset='snapshot';

-- Capture an existing owner even when subsequent projection fails.
CREATE TRIGGER bind_investing_snapshot AFTER INSERT ON provider_snapshots
WHEN NEW.provider='investing' AND NEW.dataset='snapshot'
BEGIN
  INSERT INTO provider_snapshot_bindings
    SELECT NEW.id,id FROM instruments WHERE symbol=NEW.scope;
END;
