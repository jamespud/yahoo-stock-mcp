-- Frozen read-only input contracts for replay, analytics and projections.
CREATE TABLE yahoo_inputs (
  id               TEXT PRIMARY KEY,
  library_id       TEXT NOT NULL,
  through          INTEGER NOT NULL CHECK (through >= 0),
  schema           INTEGER NOT NULL DEFAULT 1,
  run_ids_json     TEXT NOT NULL,
  calendar_version TEXT NOT NULL,
  parser_version   TEXT NOT NULL,
  mapping_version  TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX yahoo_inputs_library ON yahoo_inputs(library_id, through DESC);

CREATE TABLE yahoo_input_objects (
  input_id    TEXT NOT NULL REFERENCES yahoo_inputs(id) ON DELETE CASCADE,
  run_id      TEXT NOT NULL,
  capture_id  TEXT NOT NULL,
  digest      TEXT NOT NULL,
  seq         INTEGER NOT NULL CHECK (seq > 0),
  dataset     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (input_id, run_id, capture_id)
);
