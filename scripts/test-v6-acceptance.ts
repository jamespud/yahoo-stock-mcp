import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stageObject } from "../src/storage/yahoo-objects.js";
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
    const bodyText = '{"quoteResponse":{"result":[{"symbol":"AAPL"}]}}';
    const ref = await stageObject(resolve(tmp, "objects"), {
      id: "c1", taskKey: "task", dataset: "quote", scopeKey: "symbol:AAPL", variant: "quote",
      method: "GET", host: "query1.finance.yahoo.com", path: "/v7/finance/quote", query: { symbols: "AAPL" },
      body: null, fetchedAt: "2026-01-01T00:00:00Z", status: 200, contentType: "application/json",
      byteLength: Buffer.byteLength(bodyText), digest: "fixture", bodyText, redactedPaths: [], leaves: [], dynamic: false, error: null,
    });
    conn.db.prepare(
      `INSERT INTO yahoo_objects
       (digest,bytes,kind,root_path,created_at)
       VALUES (?,?,'body',?,?)`
    ).run(ref.digest, ref.bytes, resolve(tmp, "objects"), new Date().toISOString());
    conn.db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run("run", "c1", "task", "quote", "symbol:AAPL", "quote", "GET", "query1.finance.yahoo.com", "/v7/finance/quote", "{}", null, "2026-01-01T00:00:00Z", 200, "application/json", Buffer.byteLength(bodyText), "fixture", "", "[]", 0, null);
    conn.db.prepare(
      `INSERT INTO yahoo_capture_refs
       (run_id,capture_id,object_digest,leaf_count,commit_index,created_at)
       VALUES ('run','c1',?,?,1,?)`
    ).run(ref.digest, 1, new Date().toISOString());
    conn.close();
    const result = await verifyV6(["--db", dbPath]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.results.archive, "complete");
    assert.equal(result.results.live, "unverified");
    assert.equal(result.results.rankComplete, true);
    const oversize = await verifyV6(["--db", dbPath, "--max-bytes", "1"]);
    assert.equal(oversize.exitCode, 1);
    assert.equal(oversize.results.space, "failed");
    const objectFile = resolve(tmp, "objects", "objects", `${ref.digest}.gz`);
    const original = readFileSync(objectFile);
    writeFileSync(objectFile, Buffer.from("corrupt"));
    const corrupt = await verifyV6(["--db", dbPath]);
    assert.equal(corrupt.exitCode, 1);
    assert.equal(corrupt.results.corruptObjects, 1);
    writeFileSync(objectFile, original);
    const second = await stageObject(resolve(tmp, "objects"), {
      id: "c2", taskKey: "task", dataset: "quote", scopeKey: "symbol:AAPL", variant: "quote",
      method: "GET", host: "query1.finance.yahoo.com", path: "/v7/finance/quote", query: { symbols: "AAPL" },
      body: null, fetchedAt: "2026-01-01T00:00:00Z", status: 200, contentType: "application/json",
      byteLength: 19, digest: "fixture2", bodyText: '{"quoteResponse":{}}', redactedPaths: [], leaves: [], dynamic: false, error: null,
    });
    const db = openDatabase(dbPath);
    db.db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
      .run(second.digest, second.bytes, second.kind, resolve(tmp, "objects"), new Date().toISOString());
    db.db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run("run", "c2", "task", "quote", "symbol:AAPL", "quote", "GET", "query1.finance.yahoo.com", "/v7/finance/quote", "{}", null, "2026-01-01T00:00:00Z", 200, "application/json", 19, "fixture2", "", "[]", 0, null);
    db.db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
      .run("run", "c2", second.digest, 0, 2, new Date().toISOString());
    db.close();
    const repeated = await verifyV6(["--db", dbPath]);
    assert.equal(repeated.results.rankComplete, false);
    assert.equal(repeated.exitCode, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("verify_v6_imports_v5_source_before_archive_checks", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-acceptance-import-"));
  try {
    const source = resolve(tmp, "v5.db");
    const target = resolve(tmp, "v6");
    const legacy = openDatabase(source);
    applySqliteMigrations(legacy, loadSqliteMigrations().slice(0, 7));
    legacy.db.prepare(
      `INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('run','{}','test','success','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`
    ).run();
    const body = '{"quoteResponse":{"result":[{"symbol":"AAPL"}]}}';
    legacy.db.prepare(
      `INSERT INTO yahoo_captures
       (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,
        fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run("run", "c1", "task", "quote", "symbol:AAPL", "quote", "GET",
      "query1.finance.yahoo.com", "/v7/finance/quote", "{}", null, "2026-01-01T00:00:00Z",
      200, "application/json", Buffer.byteLength(body), "d1", body, "[]", 0, null);
    legacy.db.prepare(
      `INSERT INTO yahoo_leaves(run_id,capture_id,task_key,dataset,scope_key,variant,pointer,value_type,value_text)
       VALUES ('run','c1','task','quote','symbol:AAPL','quote','/quoteResponse/result/0/symbol','string','"AAPL"')`
    ).run();
    legacy.close();
    const result = await verifyV6(["--source", source, "--target", target]);
    assert.equal(result.exitCode, 0);
    assert.equal((result.results.imported as any).sealed, true);
    assert.equal(result.results.archive, "complete");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
