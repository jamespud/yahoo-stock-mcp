CREATE TABLE yahoo_input_watermarks (
  input_id   TEXT NOT NULL REFERENCES yahoo_inputs(id) ON DELETE CASCADE,
  library_id TEXT NOT NULL,
  scope_key  TEXT NOT NULL,
  dataset    TEXT NOT NULL,
  through    INTEGER NOT NULL CHECK (through >= 0),
  PRIMARY KEY (input_id, scope_key, dataset)
);
CREATE INDEX yahoo_input_watermarks_scope ON yahoo_input_watermarks(library_id, scope_key, dataset, through DESC);
