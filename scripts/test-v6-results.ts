import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { settle } from "../src/storage/yahoo-scopes.js";
import { createGroup, readGroupResults, updateGroupResult } from "../src/storage/yahoo-scopes.js";
import { planScopes } from "../src/services/yahoo-scopes.js";

test("independent_required_results", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-results-"));
  try {
    const emptyDbPath = resolve(tmp, "empty.db");
    const empty = openDatabase(emptyDbPath);
    applySqliteMigrations(empty);
    empty.close();

    process.env.YAHOO_STOCK_MCP_SQLITE_PATH = emptyDbPath;
    const storage = await import("../src/storage/yahoo-scopes.js");
    const sqlite = await import("../src/storage/sqlite.js");
    await sqlite.closeStorageBackend();
    const plan = planScopes({ symbols: ["AAPL"], includeDiscovery: false }, Date.UTC(2026, 11, 23));
    const group = await storage.createGroup(plan, Date.UTC(2026, 11, 23), "0008_yahoo_scopes");
    assert.equal(group.runIds.length, 1);
    const initial = await storage.readGroupResults(group.id);
    assert.equal(initial.length, 1);
    assert.equal(initial[0].status, "paused");
    await storage.updateGroupResult(group.id, group.runIds[0], {
      status: "complete",
      required: true,
      reasons: [],
    });
    const results = await storage.readGroupResults(group.id);
    assert.equal(results[0].status, "complete");
    assert.equal(results[0].required, true);
    await sqlite.closeStorageBackend();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const stock = { id: "stock", status: "complete" as const, required: true, reasons: [] };
  const board = { id: "board", status: "failed" as const, required: true, reasons: ["failed"] };
  const diagnostic = { id: "probe", status: "limited" as const, required: false, reasons: ["limited"] };
  const projection = { id: "projection", status: "failed" as const, required: true, reasons: ["projection"] };
  assert.equal(settle([stock, board]).exitCode, 1);
  assert.equal(settle([stock, diagnostic]).exitCode, 0);
  assert.equal(settle([stock, projection]).exitCode, 1);
  const paused = { id: "paused", status: "paused" as const, required: true, reasons: [] };
  assert.equal(settle([stock, paused]).exitCode, 2);
});

test("old_v5_database_refuses_in_place_upgrade", () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-upgrade-"));
  try {
    const dbPath = resolve(tmp, "v5.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations().slice(0, 7));
    conn.db.prepare(
      `INSERT INTO yahoo_runs
       (id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('legacy','{}','test','running','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`
    ).run();
    assert.throws(() => applySqliteMigrations(conn), /cannot upgrade a v5 database in place/);
    const versionAfterRejectedUpgrade = conn.db.prepare("SELECT version FROM schema_migrations ORDER BY version DESC").get().version;
    assert.equal(versionAfterRejectedUpgrade.slice(0, 4), "0007");
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
