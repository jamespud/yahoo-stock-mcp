import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { project, freezeInput } from "../src/services/yahoo-project.js";
import { stageObject } from "../src/storage/yahoo-objects.js";
import type { Capture } from "../src/providers/yahoo-contracts.js";

const capture: Capture = {
  id: "c1",
  taskKey: "task",
  dataset: "quote",
  scopeKey: "symbol:AAPL",
  variant: "quote",
  method: "GET",
  host: "query1.finance.yahoo.com",
  path: "/v7/finance/quote",
  query: { symbols: "AAPL" },
  body: null,
  fetchedAt: "2026-12-23T00:00:00.000Z",
  status: 200,
  contentType: "application/json",
  byteLength: 106,
  digest: "digest",
  bodyText: '{"quoteResponse":{"result":[{"symbol":"AAPL","longName":"Apple Inc.","currency":"USD","fullExchangeName":"NasdaqGS"}]}}',
  redactedPaths: [],
  leaves: [],
  dynamic: false,
  error: null,
};

test("project_without_second_fetch", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-projection-"));
  try {
    const root = resolve(tmp, "objects-root");
    const dbPath = resolve(tmp, "projection.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    const ref = await stageObject(root, capture);
    db.prepare("INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run("run", "{}", "test", "running", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
      .run(ref.digest, ref.bytes, ref.kind, root, new Date().toISOString());
    db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,
       fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run("run","c1","task","quote","symbol:AAPL","quote","GET","query1.finance.yahoo.com","/v7/finance/quote","{}",null,
        "2026-12-23T00:00:00.000Z",200,"application/json",capture.byteLength,capture.digest,"","[]",0,null);
    db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
      .run("run", "c1", ref.digest, 0, 1, new Date().toISOString());
    const result = await project(db, "run", "c1");
    assert.equal(result.status, "complete");
    assert.equal(db.prepare("SELECT symbol FROM instruments").get().symbol, "AAPL");
    const input = freezeInput(db, ["run"]);
    assert.ok(input.id);
    assert.equal(input.runIds.join(","), "run");
    assert.equal(input.objects[0].dataset, "quote");
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
