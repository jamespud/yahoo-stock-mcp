-- Historical body hashes are not source revisions. Leave unbound rows
-- unbound: neither a business key nor a digest identifies a capture.
ALTER TABLE yahoo_versions ADD COLUMN run_id TEXT;
ALTER TABLE yahoo_versions ADD COLUMN capture_id TEXT;
ALTER TABLE yahoo_versions ADD COLUMN object_digest TEXT;
ALTER TABLE yahoo_versions ADD COLUMN commit_index INTEGER;
ALTER TABLE yahoo_versions ADD COLUMN is_projection INTEGER NOT NULL DEFAULT 0;
CREATE INDEX yahoo_versions_capture ON yahoo_versions(run_id,capture_id,commit_index);

-- NULL identifies pre-snapshot manifests, whose original IDs must still verify.
ALTER TABLE yahoo_input_objects ADD COLUMN metadata_json TEXT;
