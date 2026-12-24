CREATE TABLE yahoo_objects (
  digest TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('body','empty','evidence','error')),
  root_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE yahoo_capture_refs (
  run_id       TEXT NOT NULL,
  capture_id   TEXT NOT NULL,
  object_digest TEXT NOT NULL REFERENCES yahoo_objects(digest),
  leaf_count   INTEGER NOT NULL CHECK (leaf_count >= 0),
  commit_index INTEGER NOT NULL CHECK (commit_index > 0),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (run_id, capture_id)
);
CREATE INDEX yahoo_capture_refs_object ON yahoo_capture_refs(object_digest);
