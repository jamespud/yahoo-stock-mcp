CREATE TABLE yahoo_member_versions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  raw_unique INTEGER NOT NULL,
  total INTEGER,
  matched INTEGER NOT NULL,
  member_complete INTEGER NOT NULL CHECK (member_complete IN (0,1)),
  rank_complete INTEGER NOT NULL CHECK (rank_complete IN (0,1)),
  gaps_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE yahoo_members (
  version_id TEXT NOT NULL REFERENCES yahoo_member_versions(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  market TEXT NOT NULL,
  exchange TEXT NOT NULL DEFAULT '',
  asset TEXT NOT NULL DEFAULT 'EQUITY',
  first_seen INTEGER NOT NULL,
  valid_until INTEGER,
  PRIMARY KEY (version_id, id, market)
);
CREATE INDEX yahoo_members_symbol ON yahoo_members(version_id, symbol, market);
