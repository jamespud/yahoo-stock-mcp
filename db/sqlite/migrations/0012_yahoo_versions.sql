CREATE TABLE yahoo_versions (
  id TEXT PRIMARY KEY,
  entity_key TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  available_at INTEGER,
  revision TEXT,
  value_text TEXT,
  flags_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX yahoo_versions_entity_time ON yahoo_versions(entity_key, observed_at DESC);
