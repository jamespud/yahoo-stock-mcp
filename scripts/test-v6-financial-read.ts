import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getFinancials } from "../src/services/query.service.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend } from "../src/storage/sqlite.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "financial-read-"));
  const conn = openDatabase(join(root, "test.db"));
  const old = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = conn.path;
  t.after(() => {
    closeStorageBackend();
    conn.close();
    if (old === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = old;
    rmSync(root, { recursive: true, force: true });
  });
  applySqliteMigrations(conn);
  const db = conn.db;
  db.exec("INSERT INTO instruments(id,symbol) VALUES (1,'AAPL')");
  const insert = db.prepare(`WITH RECURSIVE fields(n) AS (
      VALUES(1) UNION ALL SELECT n+1 FROM fields WHERE n < ?
    ) INSERT INTO financial_statements
      (instrument_id,statement_type,period_type,period_end,field_name,value,source,value_basis)
    SELECT 1,?,?,?,'Field '||n,'9007199254740993.0001','yahoo','restated' FROM fields`);
  function add(statement: string, period: string, end: string, count: number) {
    insert.run(count, statement, period, end);
  }
  return { db, add };
}

test("default financials include all four years of complete statements and match filtered reads", async t => {
  const { add } = fixture(t);
  for (const year of [2022, 2023, 2024, 2025]) {
    for (const statement of ["INCOME", "BALANCE", "CASHFLOW"]) {
      add(statement, "ANNUAL", `${year}-12-31`, 60);
    }
  }
  const income = await getFinancials("AAPL", "INCOME", "ANNUAL");
  assert.ok(income);
  assert.equal(income.periods.length, 4);
  const all = await getFinancials("AAPL");
  assert.ok(all);
  assert.equal(all.periods.length, 12);
  assert.deepEqual(all.periods.filter(p => p.statementType === "INCOME"), income.periods);
  for (const p of all.periods) {
    assert.equal(Object.keys(p.fields).length, 60);
    assert.equal(p.fields["Field 60"], "9007199254740993.0001");
    assert.equal(p.fieldSources["Field 60"], "yahoo");
    assert.equal(p.fieldValueBases["Field 60"], "restated");
  }
  assert.equal(all.truncated, false);
});

test("a period limit keeps the whole newest period and its quality warnings", async t => {
  const { db, add } = fixture(t);
  add("INCOME", "ANNUAL", "2025-12-31", 60);
  add("INCOME", "QUARTERLY", "2025-09-30", 60);
  const field = "AAPL|INCOME|ANNUAL|2025-12-31|Total Revenue|reported|USD";
  db.prepare(`INSERT INTO yahoo_versions(id,entity_key,observed_at,is_projection,flags_json)
    VALUES ('withdrawn',?,1,1,'["conflict"]')`).run(field);
  const result = await getFinancials("AAPL", "income", undefined, 1);
  assert.ok(result);
  assert.equal(result.periods.length, 1);
  assert.equal(result.periods[0].periodType, "ANNUAL");
  assert.equal(Object.keys(result.periods[0].fields).length, 60);
  assert.deepEqual(result.quality, [{ field, reason: "conflict" }]);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.truncationReasons, ["periodLimit"]);
});

test("the field cap drops only an incomplete period, including when dates coincide", async t => {
  const { add } = fixture(t);
  add("INCOME", "ANNUAL", "2025-12-31", 2500);
  add("INCOME", "QUARTERLY", "2025-12-31", 2500);
  const exact = await getFinancials("AAPL");
  assert.ok(exact);
  assert.deepEqual(exact.periods.map(p => Object.keys(p.fields).length), [2500, 2500]);
  assert.equal(exact.truncated, false);
  add("INCOME", "ANNUAL", "2024-12-31", 1);
  const boundary = await getFinancials("AAPL");
  assert.ok(boundary);
  assert.deepEqual(boundary.periods, exact.periods);
  assert.equal(boundary.truncated, true);
  add("INCOME", "ANNUAL", "2026-03-31", 1);
  const capped = await getFinancials("AAPL");
  assert.ok(capped);
  assert.deepEqual(capped.periods.map(p => Object.keys(p.fields).length), [1, 2500]);
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.truncationReasons, ["fieldLimit"]);
});

test("quality overflow is reported independently of statement availability", async t => {
  const { db } = fixture(t);
  db.exec(`WITH RECURSIVE warnings(n) AS (
      VALUES(1) UNION ALL SELECT n+1 FROM warnings WHERE n < 5001
    ) INSERT INTO yahoo_versions(id,entity_key,observed_at,is_projection)
    SELECT n,'AAPL|INCOME|ANNUAL|2025-12-31|Field '||n,1,1 FROM warnings`);
  const result = await getFinancials("AAPL");
  assert.ok(result);
  assert.deepEqual(result.periods, []);
  assert.equal(result.quality.length, 5000);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.truncationReasons, ["qualityLimit"]);
});
