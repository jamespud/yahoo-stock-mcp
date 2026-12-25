import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { stageObject, readBody, objectKind } from "../src/storage/yahoo-objects.js";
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
  byteLength: 12,
  digest: "digest",
  bodyText: '{"ok":true}',
  redactedPaths: [],
  leaves: [],
  dynamic: false,
  error: null,
};

test("one_object_two_refs", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-objects-"));
  try {
    const root = resolve(tmp, "objects-root");
    const dbPath = resolve(tmp, "objects.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    const first = await stageObject(root, capture);
    db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)").run(first.digest, first.bytes, first.kind, root, new Date().toISOString());
    const second = await stageObject(root, capture);
    assert.equal(first.digest, second.digest);
    db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('run','{}','test','success','t','t')`);
    db.prepare(`INSERT INTO yahoo_captures VALUES
      ('run',?,'task','quote','symbol:AAPL','quote','GET','h','/','{}',NULL,'t',200,'application/json',?,?, '','[]',0,NULL)`)
      .run(capture.id, first.bytes, first.digest);
    db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)").run("run", "c1", first.digest, 0, 1, new Date().toISOString());
    const body = await readBody(db, "run", "c1");
    assert.deepEqual(body, Buffer.from(capture.bodyText));
    const script = objectKind({ ...capture, status: 404, error: "not found" });
    assert.equal(script, "evidence");
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("deduplication rejects a damaged committed gzip instead of reusing it", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "v6-dedup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = await stageObject(root, capture);
  writeFileSync(resolve(root, "objects", first.digest + ".gz"), "truncated");
  await assert.rejects(stageObject(root, capture), /CORRUPT|DIGEST/);
});
