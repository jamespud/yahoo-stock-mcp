-- Preserve enough immutable capture metadata for a second consumer to reuse
-- a published response without storing inline body text in the work table.
ALTER TABLE yahoo_work_captures ADD COLUMN content_type TEXT NOT NULL DEFAULT 'application/json';
ALTER TABLE yahoo_work_captures ADD COLUMN http_status INTEGER NOT NULL DEFAULT 200;
ALTER TABLE yahoo_work_captures ADD COLUMN error_text TEXT;
ALTER TABLE yahoo_work_captures ADD COLUMN redacted_paths_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE yahoo_work_captures ADD COLUMN dynamic INTEGER NOT NULL DEFAULT 0;
