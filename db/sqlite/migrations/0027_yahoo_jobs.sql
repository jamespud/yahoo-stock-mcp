-- Each attempt has a private staging directory named after its owner.
CREATE TABLE yahoo_generation_leases (
  job_id TEXT PRIMARY KEY REFERENCES yahoo_generation_jobs(job_id) ON DELETE CASCADE,
  owner TEXT NOT NULL UNIQUE,
  expires_at_ms INTEGER NOT NULL
);

-- Give pre-migration workers one lease interval to finish. Both readers
-- and writers must agree on which jobs still block publication or reuse.
CREATE VIEW yahoo_active_generation_jobs AS
SELECT j.job_id, j.input_id, l.owner
FROM yahoo_generation_jobs j
LEFT JOIN yahoo_generation_leases l ON l.job_id = j.job_id
WHERE j.state IN ('staging','staged','running')
  AND COALESCE(l.expires_at_ms, (julianday(j.created_at) - 2440587.5) * 86400000 + 60000)
      > (julianday('now') - 2440587.5) * 86400000;
