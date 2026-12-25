import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRule, compareMembers } from "../src/providers/yahoo-criteria.js";

test("opr_criteria_is_data", () => {
  const payload = {
    criteria: {
      operator: "AND",
      operands: [
        { operator: "gt", operands: ["dayvolume", 100] },
        { operator: "GT", operands: ["open_interest", 500] },
        { operator: "eq", operands: ["exchange", "OPR"] },
      ],
    },
    sortField: "open_interest",
    sortType: "desc",
    quoteType: "option",
  };
  const rule = parseRule(payload);
  assert.deepEqual(rule?.filters, [["dayvolume", "gt", 100], ["open_interest", "gt", 500], ["exchange", "eq", "OPR"]]);
  assert.equal(rule?.quoteType, "OPTION");
  assert.equal(parseRule(JSON.stringify(payload))?.sortType, "DESC");
  assert.equal(parseRule({ ...payload, rawCriteria: JSON.stringify({ criteria: payload.criteria, sortField: "open_interest", sortType: "DESC", quoteType: "OPTION" }) })?.sortType, "DESC");
  assert.equal(parseRule({ criteria: { operator: "evil" } }), null);
  assert.equal(parseRule({ criteria: { operator: "and", operands: [{ operator: "gt", operands: ["x", 1] }, { operator: "gt", operands: ["x", 2] }] }, sortField: "x", sortType: "DESC", quoteType: "EQUITY" }), null);
  assert.equal(parseRule({ criteria: { operator: "and", operands: [{ operator: "eq", operands: ["url", "https://evil.example"] }] }, sortField: "x", sortType: "DESC", quoteType: "EQUITY" }), null);
  assert.equal(parseRule({ criteria: { operator: "and", operands: [{ operator: "gt", operands: ["x", 1] }] }, sortField: "x", sortType: "SIDEWAYS", quoteType: "EQUITY" }), null);
  assert.equal(compareMembers(["A", "B"], ["B", "A"], true), false);
  assert.equal(compareMembers(["A", "B"], ["B", "A"], false), true);
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";
import { makeTask } from "../src/providers/yahoo-contracts.js";
import { screenPage } from "../src/services/yahoo-pages.js";
import { saveScreenEvidence } from "../src/storage/yahoo-members.js";

test("screen evidence preserves parsed rule and equivalence", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-criteria-"));
  const previous = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  try {
    const dbPath = resolve(tmp, "criteria.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    conn.db.prepare(
      `INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('run','{}','test','running','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`
    ).run();
    const query = { operator: "and", operands: [{ operator: "eq", operands: ["region", "us"] }] };
    const body = { query, sortField: "ticker", sortType: "DESC", quoteType: "EQUITY", size: 250, offset: 0 };
    const task = makeTask({
      dataset: "screener", scopeKey: "market:US", variant: "custom:region:0",
      request: {
        host: "query1.finance.yahoo.com", method: "POST", path: "/v1/finance/screener",
        query: { lang: "en-US", region: "US", formatted: "false" }, body,
      },
    });
    conn.db.prepare(
      `INSERT INTO yahoo_tasks
       (run_id,task_key,dataset,scope_key,variant,method,host,path,query_json,body_text,status,attempts,dynamic)
       VALUES (?,?,?,?,?,?,?,?,?,?,'pending',0,0)`
    ).run("run", task.taskKey, task.dataset, task.scopeKey, task.variant, task.request.method,
      task.request.host, task.request.path, JSON.stringify(task.request.query), JSON.stringify(body));
    conn.close();
    process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
    const data = {
      finance: { result: [{
        total: 1, start: 0, quotes: [{ symbol: "AAPL" }],
        rawCriteria: JSON.stringify({ criteria: query, sortField: "ticker", sortType: "DESC", quoteType: "EQUITY" }),
      }] },
    };
    const page = await screenPage("run", task, data, "digest-1");
    assert.equal(page.failure, undefined);
    const db = await sqliteDatabase();
    assert.ok(page.evidence);
    saveScreenEvidence(db, "run", task.taskKey, page.evidence);
    const evidence = db.prepare(
      "SELECT source_version,rule_json,rule_equivalent,sort_equivalent FROM yahoo_screen_evidence WHERE run_id=? AND task_key=?"
    ).get("run", task.taskKey) as any;
    assert.equal(evidence.source_version, "digest-1");
    assert.equal(evidence.rule_equivalent, 1);
    assert.equal(evidence.sort_equivalent, 1);
    assert.ok(JSON.parse(evidence.rule_json).filters.length === 1);
  } finally {
    await closeStorageBackend();
    if (previous === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previous;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("criteria metadata cannot override raw filters, type or sort", () => {
  const query = { operator: "AND", operands: [{ operator: "GT", operands: ["dayvolume", 100] }] };
  const meta = { quoteType: "OPTION", sortField: "dayvolume", sortType: "DESC" };
  const raw = JSON.stringify({ query, ...meta });
  assert.deepEqual(parseRule({ rawCriteria: query, criteriaMeta: meta })?.filters, [["dayvolume", "gt", 100]]);
  assert.equal(parseRule({ rawCriteria: raw, criteriaMeta: { ...meta, sortType: "ASC" } }), null);
  assert.equal(parseRule({ rawCriteria: raw, quoteType: "EQUITY" }), null);
  assert.equal(parseRule({ rawCriteria: raw, criteria: { ...query, operands: [{ operator:"gt", operands:["dayvolume", 1] }] } }), null);
  assert.equal(parseRule(raw.replace('"sortType":', '"sortType":"ASC","sortType":')), null);
  for (const field of ["url", "unknown", "constructor"]) {
    assert.equal(parseRule({ ...meta, query: { ...query, operands: [{ operator: "gt", operands: [field, 1] }] } }), null);
  }
  assert.equal(parseRule({ ...meta, query, quoteType: "FUTURE_UNKNOWN" }), null);
  assert.equal(compareMembers(["A", "A"], ["A"], false), false);
});
