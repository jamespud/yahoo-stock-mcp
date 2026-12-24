-- Bind quality evidence, version-ledger revisions and standard projection
-- references into the deterministic frozen input identity.
ALTER TABLE yahoo_inputs ADD COLUMN quality_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE yahoo_inputs ADD COLUMN versions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE yahoo_inputs ADD COLUMN standard_json TEXT NOT NULL DEFAULT '[]';
