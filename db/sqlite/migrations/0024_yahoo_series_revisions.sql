-- A cursor must survive reconnects without keeping a WAL reader open.
ALTER TABLE yahoo_library ADD COLUMN series_cursor_key BLOB;
UPDATE yahoo_library SET series_cursor_key = randomblob(32) WHERE id = 1;

-- Observations and template versions are appended. Keep only the before-images
-- of the three projections changed in place by recordTemplate / recordSeries.
-- For a snapshot at N, the first revision after N contains the visible value.
CREATE TABLE yahoo_series_revisions (
  revision INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('field','mapping','capability')),
  source_rowid INTEGER NOT NULL,
  prior TEXT NOT NULL
);
CREATE INDEX yahoo_series_prior ON yahoo_series_revisions(run_id,kind,source_rowid,revision);

CREATE TRIGGER yahoo_series_field_update BEFORE UPDATE ON yahoo_field_registry
WHEN (OLD.names_json,OLD.unit,OLD.period,OLD.origin) IS NOT (NEW.names_json,NEW.unit,NEW.period,NEW.origin)
BEGIN
  INSERT INTO yahoo_series_revisions(run_id,kind,source_rowid,prior)
  VALUES (OLD.run_id,'field',OLD.rowid,json_object(
    'names',OLD.names_json,'unit',OLD.unit,'period',OLD.period,'origin',OLD.origin));
END;

CREATE TRIGGER yahoo_series_mapping_update BEFORE UPDATE ON yahoo_field_mappings
WHEN (OLD.canonical,OLD.ambiguous) IS NOT (NEW.canonical,NEW.ambiguous)
BEGIN
  INSERT INTO yahoo_series_revisions(run_id,kind,source_rowid,prior)
  VALUES (OLD.run_id,'mapping',OLD.rowid,json_object('canonical',OLD.canonical,'ambiguous',OLD.ambiguous));
END;

CREATE TRIGGER yahoo_series_capability_update BEFORE UPDATE ON yahoo_field_capabilities
WHEN (OLD.status,OLD.http_status,OLD.checked_at,OLD.history_end)
  IS NOT (NEW.status,NEW.http_status,NEW.checked_at,NEW.history_end)
BEGIN
  INSERT INTO yahoo_series_revisions(run_id,kind,source_rowid,prior)
  VALUES (OLD.run_id,'capability',OLD.rowid,json_object(
    'status',OLD.status,'httpStatus',OLD.http_status,'checkedAt',OLD.checked_at,'historyEnd',OLD.history_end));
END;
