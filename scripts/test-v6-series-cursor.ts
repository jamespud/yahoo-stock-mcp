import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";
import { queryYahooSeries } from "../src/storage/yahoo-registry.js";

const views = ["fields", "observations", "templates", "capabilities"] as const;

function fixture(t: TestContext, beforeUpgrade = false) {
  const dir = mkdtempSync(join(tmpdir(), "series-cursor-"));
  const path = join(dir, "test.db");
  const previous = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = path;
  const writer = openDatabase(path);
  t.after(() => {
    closeStorageBackend();
    writer.close();
    if (previous === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  applySqliteMigrations(writer, beforeUpgrade ? loadSqliteMigrations().slice(0, 23) : undefined);
  const { db } = writer;
  db.exec(`
    INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('r','{}','v6','running','2026-01-01','2026-01-01');
    INSERT INTO yahoo_captures(run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,
      fetched_at,http_status,byte_length,digest,body_text,redacted_paths_json)
      VALUES ('r','c','task','series','symbol:ABC','annual','GET','fixture','/series','{}','2026-01-01',200,0,'d','','[]');
  `);
  function append(key: string) {
    db.prepare("INSERT INTO yahoo_field_registry VALUES ('r',?,'12M','USD','{\"name\":\"original\"}','snapshot')").run(key);
    db.prepare("INSERT INTO yahoo_field_mappings VALUES ('r',?,'Revenue',0)").run(key);
    db.prepare("INSERT INTO yahoo_template_versions VALUES ('r','layout',?,'2026-01-01','[]','[]','parsed')").run(key);
    db.prepare("INSERT INTO yahoo_field_capabilities VALUES ('r','ABC',?,'verified','2026-01-01',200,NULL)").run(key);
    db.prepare(`INSERT INTO yahoo_observations VALUES
      ('r','c','ABC',?,'2025-12-31',1,'12M','USD','reported',10,?,0,'2026-01-01')`).run(key, key);
  }
  for (const key of ["B", "D", "F"]) append(key);
  function change() {
    db.exec("BEGIN IMMEDIATE");
    for (const key of ["A", "C", "G"]) append(key);
    db.exec(`
      UPDATE yahoo_field_registry SET names_json='{"name":"changed"}',unit='EUR' WHERE series_key='D';
      UPDATE yahoo_field_mappings SET canonical=NULL,ambiguous=1 WHERE series_key='D';
      UPDATE yahoo_field_capabilities SET status='restricted',http_status=403,history_end=42 WHERE series_key='D';
      INSERT INTO yahoo_observations VALUES
        ('r','c','ABC','D','2025-12-31',1,'12M','USD','reported',20,'D',0,'2026-01-02');
      INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
        VALUES ('new','{}','v6','running','2026-01-02','2026-01-02');
      COMMIT;
    `);
  }
  return { db, path, change, writer };
}

for (const view of views) {
  test(`${view} pins order, joins and aggregates across commits and reconnects`, async (t) => {
    const { db, change } = fixture(t);
    (await sqliteDatabase()).exec("PRAGMA query_only=ON");
    const first = await queryYahooSeries({ view, limit: 1 });
    assert.ok(first.nextCursor);
    assert.equal(first.nextOffset, null);
    change();
    const middle = await queryYahooSeries({ runId: "r", view, limit: 3 });
    db.exec(`
      UPDATE yahoo_field_mappings SET canonical='Replacement',ambiguous=0 WHERE series_key='D';
      UPDATE yahoo_field_registry SET names_json='{}',unit='JPY' WHERE series_key='D';
      UPDATE yahoo_field_capabilities SET status='metadata_only',history_end=NULL WHERE series_key='D';
    `);
    closeStorageBackend();
    (await sqliteDatabase()).exec("PRAGMA query_only=ON");
    const tail = await queryYahooSeries({ view, cursor: first.nextCursor, limit: 2 });
    assert.equal(tail.runId, "r");
    assert.equal(tail.nextCursor, null);
    assert.deepEqual([...first.rows, ...tail.rows].map(r => r.key ?? r.digest), ["B", "D", "F"]);
    const row = tail.rows[0];
    if (view !== "templates") {
      assert.equal(row.canonical, "Revenue");
      assert.equal(row.ambiguous, 0);
      const later = await queryYahooSeries({ view, cursor: middle.nextCursor! });
      assert.equal(later.rows[0].canonical, null);
      assert.equal(later.rows[0].ambiguous, 1);
    }
    if (view === "fields") assert.deepEqual(row.names, { name: "original" });
    if (view === "fields" || view === "observations") assert.equal(row.unit, "USD");
    if (view === "observations") assert.equal(row.conflict, 0);
    if (view === "capabilities") {
      assert.equal(row.status, "verified");
      assert.equal(row.historyEnd, null);
      assert.equal(row.httpStatus, 200);
      assert.equal(row.observations, 1);
    }
    assert.deepEqual(await queryYahooSeries({ view, cursor: first.nextCursor, limit: 2 }), tail);
    assert.equal((await queryYahooSeries({ view })).runId, "new");
  });
}

test("cursor binds the library, catalog, run, filters, ordering and position", async (t) => {
  const { db } = fixture(t);
  const query = { symbol: "abc", limit: 1 };
  const { nextCursor: cursor } = await queryYahooSeries(query);
  assert.ok(cursor);
  const page = await queryYahooSeries({ ...query, symbol: " ABC ", cursor, limit: 2 });
  assert.deepEqual(page.rows.map(row => row.key), ["D", "F"]);
  for (const change of [
    { runId: "another" }, { view: "fields" as const }, { symbol: undefined }, { symbol: "XYZ" },
    { key: "D" }, { offset: 1 }, { cursor: "" }, { cursor: cursor + "!" }, { cursor: cursor.slice(1) },
  ]) await assert.rejects(queryYahooSeries({ ...query, cursor, ...change }), /cursor/i);
  db.exec("UPDATE yahoo_runs SET catalog_version='new'");
  await assert.rejects(queryYahooSeries({ ...query, cursor }), /cursor/i);
  db.exec("UPDATE yahoo_runs SET catalog_version='v6'; UPDATE yahoo_library SET library_id='other'");
  await assert.rejects(queryYahooSeries({ ...query, cursor }), /cursor/i);
});

test("a cursor started while running never switches to final-state offsets or late mappings", async t => {
  const { db, change } = fixture(t);
  db.exec("DELETE FROM yahoo_field_mappings WHERE series_key='D'");
  const query = { runId: "r", view: "fields" as const, limit: 1 };
  const first = await queryYahooSeries(query);
  change();
  db.exec(`
    INSERT INTO yahoo_field_mappings VALUES ('r','D','Late',0);
    UPDATE yahoo_runs SET status='success' WHERE id='r';
  `);
  const middle = await queryYahooSeries({ ...query, cursor: first.nextCursor! });
  assert.equal(middle.nextOffset, null);
  assert.equal(middle.rows[0].key, "D");
  assert.equal(middle.rows[0].canonical, null);
  const end = await queryYahooSeries({ ...query, cursor: middle.nextCursor! });
  assert.equal(end.rows[0].key, "F");
  assert.equal(end.nextCursor, null);
  assert.equal((await queryYahooSeries(query)).nextOffset, 1);
});

test("only inactive replay supports positive offsets, including sealed v5 running archives", async (t) => {
  const { db } = fixture(t);
  for (const view of views) {
    const query = { runId: "r", view, limit: 1 };
    db.exec("UPDATE yahoo_runs SET status='running', work_snapshot=NULL");
    await assert.rejects(queryYahooSeries({ ...query, offset: 1 }), /offset/i);
    for (const status of ["success", "partial", "failed", "cancelled", "sealed"]) {
      if (status === "sealed") db.exec("UPDATE yahoo_runs SET status='running',work_snapshot='v5-sealed:r'");
      else db.prepare("UPDATE yahoo_runs SET status=?").run(status);
      const first = await queryYahooSeries({ ...query, offset: 0 });
      assert.equal(first.nextOffset, 1);
      const second = await queryYahooSeries({ ...query, offset: 1 });
      assert.equal(second.rows[0].key ?? second.rows[0].digest, "D");
      assert.equal(second.nextOffset, 2);
    }
    db.exec("UPDATE yahoo_runs SET work_snapshot=NULL,status='partial',owner_token='busy',owner_pid=1");
    await assert.rejects(queryYahooSeries({ ...query, offset: 1 }), /offset/i);
    db.exec("UPDATE yahoo_runs SET owner_token=NULL,owner_pid=NULL");
  }
});

test("pre-0024 terminal and sealed archives replay read-only and upgrade without losing rows", async (t) => {
  const { db, writer } = fixture(t, true);
  (await sqliteDatabase()).exec("PRAGMA query_only=ON");
  await assert.rejects(queryYahooSeries({ view: "fields", offset: 1 }), /offset|0024/i);
  for (const state of ["status='success'", "status='paused',work_snapshot='v5-sealed:r'"]) {
    db.exec("UPDATE yahoo_runs SET " + state);
    for (const view of views) {
      const page = await queryYahooSeries({ view, limit: 1, offset: 1 });
      assert.equal(page.rows[0].key ?? page.rows[0].digest, "D");
      assert.equal(page.nextOffset, 2);
    }
  }
  applySqliteMigrations(writer);
  const page = await queryYahooSeries({ view: "fields", limit: 1 });
  assert.ok(page.nextCursor);
  db.exec("UPDATE yahoo_field_mappings SET canonical=NULL,ambiguous=1");
  const next = await queryYahooSeries({ view: "fields", cursor: page.nextCursor });
  assert.deepEqual(next.rows.map(row => row.canonical), ["Revenue", "Revenue"]);
});

test("observation keyset breaks ties at the 500-row boundary without leaking sorting columns", async t => {
  const { db } = fixture(t);
  db.exec(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<501)
    INSERT INTO yahoo_observations SELECT 'r','c','ABC','X','2025-12-31',1,'12M','USD','reported',
      n,'same',0,'2026-01-01' FROM numbers`);
  const query = { key: "X", symbol: "ABC", limit: 500 };
  const first = await queryYahooSeries(query);
  assert.equal(first.rows.length, 500);
  assert.ok(first.nextCursor);
  db.exec(`INSERT INTO yahoo_observations VALUES
    ('r','c','ABC','X','2025-12-31',1,'12M','USD','reported',500.5,'same',0,'2026-01-02')`);
  const last = await queryYahooSeries({ ...query, cursor: first.nextCursor });
  assert.deepEqual(last.rows.map(row => row.value), [501]);
  assert.equal(last.nextCursor, null);
  assert.ok(Object.keys(last.rows[0]).every(name => !name.startsWith("_")));
});

test("stdio get_yahoo_series forwards the cursor, rejects different filters and keeps the original run", async (t) => {
  const { path, change } = fixture(t);
  const client = new Client({ name: "series-cursor", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "src/cli.ts", "server"],
    env: { YAHOO_STOCK_MCP_SQLITE_PATH: path, QUANT_ENABLED: "0" },
  }));
  t.after(() => client.close());
  async function read(args: Record<string, unknown>) {
    const result = await client.callTool({ name: "get_yahoo_series", arguments: args });
    const text = (result.content as { text: string }[])[0].text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  }
  const query = { view: "capabilities", symbol: "ABC", limit: 1 };
  const first = await read(query);
  assert.ok(first.nextCursor);
  await assert.rejects(read({ ...query, offset: 1 }), /offset/i);
  change();
  const next = { ...query, cursor: first.nextCursor };
  await assert.rejects(read({ ...next, key: "D" }), /cursor/i);
  const second = await read(next);
  assert.equal(second.rows[0].key, "D");
  assert.equal(second.rows[0].status, "verified");
  assert.equal(second.rows[0].observations, 1);
});
