import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { importV5 } from "../src/storage/yahoo-import.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";

test("v5_roundtrip_with_wal", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-import-"));
  try {
    const src = resolve(tmp, "src.db");
    const dst = resolve(tmp, "dst");
    const legacy = openDatabase(src);
    applySqliteMigrations(legacy, loadSqliteMigrations().slice(0, 7));
    legacy.db.prepare(
      `INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('run','{}','test','success','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`
    ).run();
    const body = JSON.stringify({ quoteResponse: { result: [{ symbol: "AAPL" }] } });
    legacy.db.prepare(
      `INSERT INTO yahoo_captures
       (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,
        fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run("run", "c1", "task", "quote", "symbol:AAPL", "quote", "GET", "query1.finance.yahoo.com", "/v7/finance/quote", "{}", null,
      "2026-01-01T00:00:00Z", 200, "application/json", Buffer.byteLength(body), "d1", body, "[]", 0, null);
    legacy.db.prepare(
      `INSERT INTO yahoo_leaves(run_id,capture_id,task_key,dataset,scope_key,variant,pointer,value_type,value_text)
       VALUES ('run','c1','task','quote','symbol:AAPL','quote','/quoteResponse/result/0/symbol','string','\"AAPL\"')`
    ).run();
    legacy.db.exec("PRAGMA wal_autocheckpoint = 0");
    const dryTarget = resolve(tmp, "dry-target");
    const dry = await importV5(src, dryTarget, true);
    assert.equal(dry.captures, 1);
    assert.equal(existsSync(dryTarget), false);
    const report = await importV5(src, dst);
    assert.equal(report.sealed, true);
    assert.equal(report.captures, 1);
    assert.equal(report.leaves, 1);
    assert.ok(existsSync(resolve(dst, "src.db")));

    const nonEmpty = resolve(tmp, "non-empty");
    mkdirSync(nonEmpty);
    writeFileSync(resolve(nonEmpty, "existing"), "x");
    await assert.rejects(importV5(src, nonEmpty));

    const corrupt = resolve(tmp, "corrupt.db");
    writeFileSync(corrupt, "not a database");
    await assert.rejects(importV5(corrupt, resolve(tmp, "corrupt-target")));
    legacy.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
