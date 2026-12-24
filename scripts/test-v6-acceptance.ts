import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { verifyV6 } from "./verify-yahoo-v6.js";

test("no_false_green", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-acceptance-"));
  try {
    const dbPath = resolve(tmp, "v6.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    conn.db.prepare(
      `INSERT INTO yahoo_runs
       (id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('run','{}','test','running','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`
    ).run();
    conn.db.prepare(
      `INSERT INTO yahoo_objects
       (digest,bytes,kind,root_path,created_at)
       VALUES ('d1',10,'body','.',?)`
    ).run(new Date().toISOString());
    conn.db.prepare(
      `INSERT INTO yahoo_capture_refs
       (run_id,capture_id,object_digest,leaf_count,commit_index,created_at)
       VALUES ('run','c1','d1',0,1,?)`
    ).run(new Date().toISOString());
    conn.close();
    const result = await verifyV6(["--db", dbPath]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.results.archive, "complete");
    assert.equal(result.results.live, "unverified");
    assert.equal(result.results.rankComplete, true);
    const oversize = await verifyV6(["--db", dbPath, "--max-bytes", "1"]);
    assert.equal(oversize.exitCode, 1);
    assert.equal(oversize.results.archive, "failed");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
