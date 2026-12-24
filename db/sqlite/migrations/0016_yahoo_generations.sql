CREATE TABLE yahoo_generation_jobs (
  job_id TEXT PRIMARY KEY,
  input_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'staged',
  created_at TEXT NOT NULL
);
CREATE TABLE yahoo_staging_rows (
  job_id TEXT NOT NULL REFERENCES yahoo_generation_jobs(job_id) ON DELETE CASCADE,
  dataset TEXT NOT NULL,
  market TEXT NOT NULL,
  period TEXT NOT NULL,
  row_key TEXT NOT NULL,
  row_json TEXT NOT NULL,
  PRIMARY KEY (job_id,dataset,market,period,row_key)
);
CREATE TABLE yahoo_generations (
  id TEXT PRIMARY KEY,
  input_id TEXT NOT NULL,
  parent_id TEXT,
  through INTEGER NOT NULL,
  build_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE yahoo_generation_partitions (
  generation_id TEXT NOT NULL REFERENCES yahoo_generations(id) ON DELETE CASCADE,
  dataset TEXT NOT NULL,
  market TEXT NOT NULL,
  period TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY (generation_id,dataset,market,period)
);
CREATE TABLE yahoo_partition_rows (
  generation_id TEXT NOT NULL,
  dataset TEXT NOT NULL,
  market TEXT NOT NULL,
  period TEXT NOT NULL,
  row_key TEXT NOT NULL,
  row_json TEXT NOT NULL,
  PRIMARY KEY (generation_id,dataset,market,period,row_key),
  FOREIGN KEY (generation_id,dataset,market,period) REFERENCES yahoo_generation_partitions(generation_id,dataset,market,period) ON DELETE CASCADE
);
CREATE TABLE yahoo_generation_readers (
  reader_id TEXT PRIMARY KEY,
  generation_id TEXT NOT NULL REFERENCES yahoo_generations(id),
  created_at TEXT NOT NULL,
  released_at TEXT
);
