-- A run owns its tasks. Foreground workers may only select within that run.
ALTER TABLE yahoo_tasks ADD COLUMN layer INTEGER NOT NULL DEFAULT 0 CHECK(layer BETWEEN 0 AND 4);
UPDATE yahoo_tasks SET layer = CASE
 WHEN dataset IN ('market','screener','taxonomy','probe') THEN 0
 WHEN dataset IN ('symbol-seed','summary','quote') OR (dataset='chart' AND json_extract(query_json,'$.interval')='1d') THEN 1
 WHEN dataset IN ('series','statements','discovery-page','discovery-asset','dynamic') THEN 2
 WHEN dataset='stream' THEN 4 ELSE 3 END;
CREATE INDEX yahoo_dispatch_layer ON yahoo_tasks(run_id,status,layer,updated_at);
CREATE TABLE yahoo_schedules (
  schedule_key TEXT PRIMARY KEY,
  resume_id TEXT,
  next_at INTEGER NOT NULL,
  cycles INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE yahoo_depth_queue (
  run_id TEXT NOT NULL REFERENCES yahoo_runs(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  market TEXT NOT NULL,
  layer INTEGER NOT NULL CHECK(layer IN (2,3)),
  expanded INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(run_id, symbol, market, layer)
);
