import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { claim, publish, type Lease } from "../src/storage/yahoo-work.js";
import { makeTask } from "../src/providers/yahoo-contracts.js";
import type { Capture } from "../src/providers/yahoo-contracts.js";

test("fenced_publisher_and_cancelled_consumer", () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-work-"));
  try {
    const dbPath = resolve(tmp, "work.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    const now = Date.UTC(2026, 11, 23, 0, 0, 0);
    const task = makeTask({
      dataset: "quote",
      scopeKey: "symbol:AAPL",
      variant: "quote",
      request: {
        host: "query1.finance.yahoo.com",
        method: "GET",
        path: "/v7/finance/quote",
        query: { symbols: "AAPL" },
      },
    });
    const first = claim(db, "run-a", task, now - 60_000);
    assert.ok(first);
    const fresh = claim(db, "run-b", task, now + 1);
    assert.ok(fresh);
    assert.ok(fresh.generation > first.generation);
    const capture: Capture = {
      id: "capture-a",
      taskKey: task.taskKey,
      dataset: task.dataset,
      scopeKey: task.scopeKey,
      variant: task.variant,
      method: task.request.method,
      host: task.request.host,
      path: task.request.path,
      query: { symbols: "AAPL" },
      body: null,
      fetchedAt: "2026-12-23T00:00:00.000Z",
      status: 200,
      contentType: "application/json",
      byteLength: 12,
      digest: "digest-a",
      bodyText: '{"ok":true}',
      redactedPaths: [],
      leaves: [],
      dynamic: false,
      error: null,
    };
    assert.throws(() => publish(db, first, capture, [], now), /STALE_LEASE/);
    publish(db, fresh, capture, [], now);
    const stored = db.prepare(
      "SELECT published, active_consumers FROM yahoo_work_captures WHERE work_key = ?"
    ).get(fresh.key);
    assert.deepEqual([stored.published, stored.active_consumers], [1, 1]);
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
