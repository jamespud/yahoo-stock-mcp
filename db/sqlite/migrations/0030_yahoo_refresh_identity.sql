-- Preserve the selected local identity and the independent projection result across retries.
ALTER TABLE yahoo_stock_refresh ADD COLUMN instrument_id INTEGER;
ALTER TABLE yahoo_compat_sync ADD COLUMN projection_json TEXT;
