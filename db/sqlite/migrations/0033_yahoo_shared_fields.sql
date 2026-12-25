-- Only runs without financial probes or template discovery can own a shared
-- registry. The reference always targets the original owner, never a chain.
ALTER TABLE yahoo_runs ADD COLUMN field_source TEXT REFERENCES yahoo_runs(id);
ALTER TABLE yahoo_runs ADD COLUMN field_digest TEXT;
CREATE UNIQUE INDEX yahoo_frozen_fields ON yahoo_runs(field_digest) WHERE field_digest IS NOT NULL;
CREATE INDEX yahoo_field_source ON yahoo_runs(field_source) WHERE field_source IS NOT NULL;
