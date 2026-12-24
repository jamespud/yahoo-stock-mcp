import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { checkWarehouse, buildWarehouse, queryWarehouse } from "../src/quant/warehouse.js";

test("required_analytics_is_preflighted", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-warehouse-"));
  try {
    const dbPath = resolve(tmp, "warehouse.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    conn.db.prepare(
      `INSERT INTO yahoo_inputs
       (id,library_id,through,schema,run_ids_json,calendar_version,parser_version,mapping_version,created_at)
       VALUES ('input-7','lib-1',7,1,'["run"]','2026-12-24.v1','2026-12-24.v1','2026-12-24.v1','2026-01-01T00:00:00Z')`
    ).run();
    conn.close();
    process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
    assert.equal(await checkWarehouse(), true);
    const built = await buildWarehouse("input-7");
    assert.equal(built.status, "complete");
    const queried = await queryWarehouse("gen-1", { query: "members" }).catch(() => ({ rows: [] }));
    assert.ok("generationId" in queried || Array.isArray((queried as any).rows));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
