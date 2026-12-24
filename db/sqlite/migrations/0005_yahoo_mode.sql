-- Keep the archive tables separate from run ownership and CLI mode state.
ALTER TABLE yahoo_runs ADD COLUMN retry_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (retry_at_ms >= 0);
ALTER TABLE yahoo_runs ADD COLUMN owner_pid INTEGER CHECK (owner_pid > 0);
ALTER TABLE yahoo_runs ADD COLUMN owner_start_ticks TEXT;
ALTER TABLE yahoo_runs ADD COLUMN owner_token TEXT CHECK ((owner_pid IS NULL) = (owner_token IS NULL));

-- CLI mode is remembered even for Yahoo-only symbols that have no instrument row.
CREATE TABLE yahoo_sync_modes (
  symbol TEXT PRIMARY KEY COLLATE NOCASE,
  mode   TEXT NOT NULL CHECK (mode IN ('all', 'compact'))
);

-- Only instruments registered at CLI run creation are eligible for legacy writes.
CREATE TABLE yahoo_compat_sync (
  run_id        TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  instrument_id INTEGER NOT NULL,
  symbol        TEXT NOT NULL COLLATE NOCASE,
  full_sync     INTEGER NOT NULL CHECK (full_sync IN (0, 1)),
  intraday      TEXT,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'running', 'success', 'partial', 'failed')),
  PRIMARY KEY (run_id, instrument_id)
);
