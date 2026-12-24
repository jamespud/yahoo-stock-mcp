-- Immutable columnar warehouse generations. Parquet files live beside the
-- SQLite database and are addressed only through a verified manifest.
CREATE TABLE yahoo_warehouse_manifests (
  generation_id   TEXT PRIMARY KEY REFERENCES yahoo_generations(id) ON DELETE CASCADE,
  input_id        TEXT NOT NULL,
  root_path       TEXT NOT NULL,
  manifest_path   TEXT NOT NULL,
  manifest_json   TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  schema          INTEGER NOT NULL CHECK (schema = 1),
  created_at      TEXT NOT NULL
);

CREATE TABLE yahoo_generation_files (
  generation_id TEXT NOT NULL REFERENCES yahoo_generations(id) ON DELETE CASCADE,
  dataset       TEXT NOT NULL,
  market        TEXT NOT NULL,
  period        TEXT NOT NULL,
  row_count     INTEGER NOT NULL CHECK (row_count >= 0),
  file_bytes    INTEGER NOT NULL CHECK (file_bytes >= 0),
  digest        TEXT NOT NULL,
  format        TEXT NOT NULL CHECK (format = 'parquet'),
  relative_path TEXT NOT NULL,
  schema_json   TEXT NOT NULL,
  PRIMARY KEY (generation_id, dataset, market, period)
);
CREATE INDEX yahoo_generation_files_dataset ON yahoo_generation_files(generation_id, dataset, market);

CREATE TABLE yahoo_scheduler_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  slot       INTEGER NOT NULL DEFAULT 0 CHECK (slot >= 0),
  updated_at TEXT NOT NULL
);
INSERT INTO yahoo_scheduler_state(id,slot,updated_at) VALUES (1,0,CURRENT_TIMESTAMP);

CREATE TABLE yahoo_library (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  library_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
INSERT INTO yahoo_library(id,library_id,created_at)
VALUES (1, lower(hex(randomblob(16))), CURRENT_TIMESTAMP);
