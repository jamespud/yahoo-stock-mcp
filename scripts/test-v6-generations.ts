import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { publishGeneration, pinGeneration, stagePartitionRows } from "../src/storage/yahoo-generations.js";

test("late_revision_does_not_skip_partition", () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-generations-"));
  try {
    const dbPath = resolve(tmp, "generations.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    stagePartitionRows(db, "job-1", [
      { dataset: "financials", market: "US", period: "2025-01", key: "JPM", row: { value: "101.25" } },
      { dataset: "daily", market: "US", period: "2024-01", key: "JPM:2024-01-02", row: { close: 10 } },
    ]);
    const g1 = publishGeneration(db, "job-1", "input-7", null);
    const reader = pinGeneration(db, g1);
    assert.equal(reader.through, 7);
    stagePartitionRows(db, "job-2", [
      { dataset: "financials", market: "US", period: "2025-01", key: "JPM", row: { value: "102.5" } },
    ]);
    const g2 = publishGeneration(db, "job-2", "input-8", g1);
    assert.equal(pinGeneration(db, g2).through, 8);
    const changed = db.prepare("SELECT dataset,period FROM yahoo_generation_partitions WHERE generation_id = ? ORDER BY dataset,period").all(g2) as any[];
    assert.ok(changed.some((row) => row.dataset === "financials" && row.period === "2025-01"));
    assert.ok(changed.some((row) => row.dataset === "daily" && row.period === "2024-01"));
    assert.equal(
      db.prepare("SELECT COUNT(*) c FROM yahoo_partition_rows WHERE generation_id = ? AND dataset = 'daily'").get(g2).c,
      1,
    );
    assert.throws(() => publishGeneration(db, "job-3", "input-9", g1), /STALE_PARENT/);
    reader.release();
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
