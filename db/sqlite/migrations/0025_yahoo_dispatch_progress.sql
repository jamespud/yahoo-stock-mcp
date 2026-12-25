-- Authentication and redirection can be throttled independently of the data host.
ALTER TABLE yahoo_tasks ADD COLUMN retry_host TEXT;
ALTER TABLE yahoo_scope_results ADD COLUMN probe_prefix INTEGER NOT NULL DEFAULT 0 CHECK(probe_prefix>=0);
CREATE INDEX yahoo_work_run_claims ON yahoo_work_claims(run_id, released_at);
CREATE INDEX yahoo_attempt_generation ON yahoo_budget_attempts(run_id,work_key,generation);
