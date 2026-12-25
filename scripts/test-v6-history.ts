import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { scanLeaves } from "../src/storage/yahoo-history.js";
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
  byteLength: 0,
  digest: "digest",
  bodyText: "",
  redactedPaths: [],
  leaves: [],
  dynamic: false,
  error: null,
};

test("cursor_survives_append_not_cross_library", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-history-"));
  try {
    const root = resolve(tmp, "objects-root");
    const dbPath = resolve(tmp, "history.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    const ref = await stageObject(root, capture);
    db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
      .run(ref.digest, ref.bytes, ref.kind, root, new Date().toISOString());
    db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('run','{}','test','success','t','t')`);
    db.prepare(`INSERT INTO yahoo_captures VALUES
      ('run',?,'task','quote','symbol:AAPL','quote','GET','h','/','{}',NULL,'t',200,'application/json',?,?, '','[]',0,NULL)`)
      .run(capture.id, ref.bytes, ref.digest);
    db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
      .run("run", "c1", ref.digest, 0, 1, new Date().toISOString());
    const empty = await scanLeaves(db, { runId: "run", captureId: "c1", limit: 1 }, 4096, Date.now() + 1000);
    assert.equal(empty.rows.length, 0);
    assert.equal(empty.nextCursor, null);
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("cursor_binds_capture_and_pages_exact_leaves", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-history-page-"));
  try {
    const root = resolve(tmp, "objects-root");
    const dbPath = resolve(tmp, "history.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    const body = '{"a":1,"b":{"c":true},"d":null}';
    const capture: Capture = {
      ...captureFixture(), id: "c2", bodyText: body, byteLength: Buffer.byteLength(body), digest: "fixture2",
    };
    const ref = await stageObject(root, capture);
    db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
      .run(ref.digest, ref.bytes, ref.kind, root, new Date().toISOString());
    db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('run','{}','test','success','t','t')`);
    db.prepare(`INSERT INTO yahoo_captures VALUES
      ('run',?,'task','quote','symbol:AAPL','quote','GET','h','/','{}',NULL,'t',200,'application/json',?,?, '','[]',0,NULL)`)
      .run(capture.id, ref.bytes, ref.digest);
    db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
      .run("run", "c2", ref.digest, 3, 1, new Date().toISOString());
    const first = await scanLeaves(db, { runId: "run", captureId: "c2", limit: 2 }, 4096, Date.now() + 1000);
    assert.equal(first.rows.length, 2);
    assert.ok(first.nextCursor);
    const library = db.prepare("SELECT library_id FROM yahoo_library WHERE id = 1").get() as any;
    db.prepare("UPDATE yahoo_library SET library_id = 'other-library' WHERE id = 1").run();
    await assert.rejects(scanLeaves(db, { runId: "run", captureId: "c2", limit: 2, cursor: first.nextCursor! }, 4096, Date.now() + 1000), /another library/);
    db.prepare("UPDATE yahoo_library SET library_id = ? WHERE id = 1").run(library.library_id);
    const second = await scanLeaves(db, { runId: "run", captureId: "c2", limit: 2, cursor: first.nextCursor! }, 4096, Date.now() + 1000);
    assert.equal(second.rows.length, 1);
    assert.equal(second.nextCursor, null);
    await assert.rejects(
      scanLeaves(db, { runId: "other", captureId: "c2", limit: 2, cursor: first.nextCursor! }, 4096, Date.now() + 1000),
      /another capture/
    );
    const prefixed = await scanLeaves(db, { runId: "run", captureId: "c2", pointer: "/b", limit: 5 }, 4096, Date.now() + 1000);
    assert.deepEqual(prefixed.rows.map((row) => row.pointer), ["/b/c"]);
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function captureFixture(): Capture {
  return {
    id: "c1", taskKey: "task", dataset: "quote", scopeKey: "symbol:AAPL", variant: "quote", method: "GET",
    host: "query1.finance.yahoo.com", path: "/v7/finance/quote", query: { symbols: "AAPL" }, body: null,
    fetchedAt: "2026-12-23T00:00:00.000Z", status: 200, contentType: "application/json", byteLength: 0,
    digest: "digest", bodyText: "", redactedPaths: [], leaves: [], dynamic: false, error: null,
  };
}
