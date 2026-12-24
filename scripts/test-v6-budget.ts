import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { reserve, extend, settleAttempt, setBudgetLimit } from "../src/storage/yahoo-budget.js";

test("midnight_crash_and_unknown_size", () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-budget-"));
  try {
    const dbPath = resolve(tmp, "budget.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    db.prepare(
      `INSERT INTO yahoo_runs
       (id,manifest_json,catalog_version,status,started_at,updated_at,max_requests,max_bytes)
       VALUES ('run','{}','test','running','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',2,100)`
    ).run();
    const priorDay = Date.UTC(2026, 11, 22, 23, 59, 59);
    const nextDay = Date.UTC(2026, 11, 23, 0, 0, 0);
    const first = reserve(db, { key: "k", owner: "o", generation: 1, expiresAt: nextDay, runId: "run" }, "query1.finance.yahoo.com", priorDay, 70);
    assert.ok(first);
    const second = reserve(db, { key: "k", owner: "o", generation: 1, expiresAt: nextDay, runId: "run" }, "query1.finance.yahoo.com", priorDay);
    assert.ok(second);
    assert.equal(extend(db, second, 31), false);
    const prior = db.prepare("SELECT stored_bytes FROM yahoo_budget_attempts WHERE attempt_id = ?").get(first);
    const attempt = db.prepare("SELECT stored_bytes FROM yahoo_budget_attempts WHERE attempt_id = ?").get(second);
    assert.deepEqual([prior.stored_bytes, attempt.stored_bytes], [70, 0]);
    assert.equal(db.prepare("SELECT requests_used FROM yahoo_runs WHERE id = 'run'").get().requests_used, 2);
    const otherHost = reserve(db, { key: "k2", owner: "o2", generation: 1, expiresAt: nextDay, runId: "other" }, "query2.finance.yahoo.com", nextDay);
    assert.ok(otherHost);
    assert.equal(db.prepare("SELECT bytes_used FROM yahoo_runs WHERE id = 'run'").get().bytes_used, 70);

    setBudgetLimit(db, "global:day:2026-12-23", { maxRequests: 1 });
    assert.throws(
      () => reserve(db, { key: "k3", owner: "o3", generation: 1, expiresAt: nextDay, runId: "run", market: "US" }, "query2.finance.yahoo.com", nextDay),
      /YAHOO_REQUEST_BUDGET_EXHAUSTED/,
    );
    setBudgetLimit(db, "global:day:2026-12-23", { maxRequests: 10 });
    setBudgetLimit(db, "market:US:day:2026-12-23", { maxRequests: 1 });
    db.prepare(
      `INSERT INTO yahoo_runs
       (id,manifest_json,catalog_version,status,started_at,updated_at,max_requests,max_bytes)
       VALUES ('scope-run','{}','test','running','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',10,1000)`
    ).run();
    assert.ok(reserve(db, { key: "k4", owner: "o4", generation: 1, expiresAt: nextDay, runId: "scope-run", market: "US" }, "query2.finance.yahoo.com", nextDay));
    assert.throws(
      () => reserve(db, { key: "k5", owner: "o5", generation: 1, expiresAt: nextDay, runId: "scope-run", market: "US" }, "query2.finance.yahoo.com", nextDay),
      /YAHOO_REQUEST_BUDGET_EXHAUSTED/,
    );
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
