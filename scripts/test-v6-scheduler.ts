import { test } from "node:test";
import assert from "node:assert/strict";
import { choose } from "../src/services/yahoo-scheduler.js";

test("oldest_background_survives_restart", () => {
  const now = Date.UTC(2026, 11, 23, 0, 0, 0);
  const oldest = { id: "oldest", market: "US", layer: 4, dueAt: now - 10_000, priority: 0, queuedAt: now - 10_000, background: true };
  const second = { id: "second", market: "US", layer: 4, dueAt: now - 5_000, priority: 0, queuedAt: now - 5_000, background: true };
  const fresh = { id: "fresh", market: "US", layer: 4, dueAt: now, priority: 0, queuedAt: now, background: true };
  const picked: Array<string | null> = [];
  const pending = [oldest, second, fresh];
  for (let slot = 1; slot <= 20; slot++) {
    const selected = choose([...pending, { ...fresh, id: "interactive", background: false }], slot, now);
    picked.push(selected?.id ?? null);
    if (selected?.background) pending.splice(pending.indexOf(selected),1);
  }
  assert.deepEqual([picked[9], picked[19]], ["oldest", "second"]);
  const expiredSubscription = { id: "expired", market: "US", layer: 4, dueAt: now, priority: 0, queuedAt: now, background: true, until: now - 1 };
  assert.equal(choose([expiredSubscription], 21, now), null);
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";
import { tick } from "../src/services/yahoo-scheduler.js";

test("tick persists slot and respects host retry isolation", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-scheduler-"));
  const previous = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  try {
    const dbPath = resolve(tmp, "scheduler.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    conn.db.prepare(
      `INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('run','{"priority":7}','catalog-v1','running','2026-12-23T00:00:00Z','2026-12-23T00:00:00Z')`
    ).run();
    conn.db.prepare(
      `INSERT INTO yahoo_tasks
       (run_id,task_key,dataset,scope_key,variant,method,host,path,query_json,status,attempts,dynamic)
       VALUES ('run','task-1','quote','symbol:AAPL','quote','GET','query1.finance.yahoo.com','/v7/finance/quote','{"region":"US"}','pending',0,0)`
    ).run();
    conn.db.prepare("INSERT INTO yahoo_host_retry_at(host,retry_at_ms) VALUES ('query1.finance.yahoo.com',?)")
      .run(Date.UTC(2026, 11, 23, 0, 1, 0));
    conn.close();
    process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
    const now = Date.UTC(2026, 11, 23, 0, 0, 0);
    const controller = new AbortController();
    assert.equal(await tick(now, controller.signal), null);
    assert.equal(await tick(Date.UTC(2026, 11, 23, 0, 2, 0), controller.signal), "task-1");
    const db = await sqliteDatabase();
    const state = db.prepare("SELECT * FROM yahoo_scheduler_state WHERE id=1").get() as any;
    assert.equal(state.slot, 1);
    assert.equal(state.last_job_id, "task-1");
    assert.equal(state.last_market, "US");
    assert.equal(state.last_priority, 7);
    assert.equal(state.last_calendar_version, "unknown");
  } finally {
    await closeStorageBackend();
    if (previous === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previous;
    rmSync(tmp, { recursive: true, force: true });
  }
});
