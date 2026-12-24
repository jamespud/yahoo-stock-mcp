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
import { stageObject } from "../src/storage/yahoo-objects.js";

test("fenced_publisher_and_cancelled_consumer", async () => {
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
    const objectRoot = resolve(tmp, "objects");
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
    const ref = await stageObject(objectRoot, capture);
    capture.digest = ref.digest;
    db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
      .run(ref.digest, ref.bytes, ref.kind, objectRoot, new Date().toISOString());
    assert.throws(() => publish(db, first, capture, [], now), /STALE_LEASE/);
    publish(db, fresh, capture, [], now);
    const stored = db.prepare(
      "SELECT published, active_consumers FROM yahoo_work_captures WHERE work_key = ?"
    ).get(fresh.key);
    assert.deepEqual([stored.published, stored.active_consumers], [1, 1]);
    const reused = claim(db, "run-c", task, now + 1);
    assert.ok(reused);
    assert.equal(reused?.reuse?.captureId, "capture-a");
    assert.equal(reused?.reuse?.digest, ref.digest);

    const otherDataset = makeTask({
      dataset: "summary",
      scopeKey: task.scopeKey,
      variant: "summary",
      request: task.request,
    });
    assert.equal(claim(db, "run-d", otherDataset, now + 1)?.reuse, undefined);

    db.prepare(
      `INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at,work_snapshot)
       VALUES (?,?,?,?,?,?,?)`
    ).run("run-s1", "{}", "test", "running", "2026-12-23T00:00:00Z", "2026-12-23T00:00:00Z", "snapshot-a");
    db.prepare(
      `INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at,work_snapshot)
       VALUES (?,?,?,?,?,?,?)`
    ).run("run-s2", "{}", "test", "running", "2026-12-23T00:00:00Z", "2026-12-23T00:00:00Z", "snapshot-b");
    const snapLease = claim(db, "run-s1", task, now + 2);
    assert.ok(snapLease);
    publish(db, snapLease, capture, [], now + 2);
    assert.equal(claim(db, "run-s2", task, now + 2)?.reuse, undefined);

    const expired = claim(db, "run-e", task, now + 10 * 60_000);
    assert.ok(expired);
    assert.equal(expired?.reuse, undefined);
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
