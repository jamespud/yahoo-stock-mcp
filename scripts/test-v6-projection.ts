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
  byteLength: 143,
  digest: "digest",
  bodyText: '{"quoteResponse":{"result":[{"symbol":"AAPL","regularMarketPrice":42,"longName":"Apple Inc.","currency":"USD","fullExchangeName":"NasdaqGS"}]}}',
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
        "2026-12-23T00:00:00.000Z",200,"application/json",ref.bytes,ref.digest,"","[]",0,null);
    db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
      .run("run", "c1", ref.digest, 0, 1, new Date().toISOString());
    const result = await project(db, "run", "c1");
    assert.equal(result.status, "complete");
    assert.equal(db.prepare("SELECT symbol FROM instruments").get().symbol, "AAPL");
    const input = freezeInput(db, ["run"]);
    assert.ok(input.id);
    assert.equal(input.runIds.join(","), "run");
    assert.equal(input.objects[0].dataset, "quote");
    // Older archives could mark a shared object as evidence when a 403 arrived first.
    db.exec("UPDATE yahoo_objects SET kind='evidence'");
    assert.equal(freezeInput(db, ["run"]).id, input.id);
    db.exec("DELETE FROM yahoo_library");
    assert.throws(() => freezeInput(db, ["run"]), /library/i);
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test("a missing or swapped capture reference cannot become a frozen research input", async t => {
  const dir = mkdtempSync(resolve(tmpdir(), "yahoo-input-integrity-"));
  const conn = openDatabase(resolve(dir, "archive.db"));
  t.after(() => { conn.close(); rmSync(dir, { recursive: true, force: true }); });
  applySqliteMigrations(conn);
  const { db } = conn;
  const time = capture.fetchedAt;
  const original = await stageObject(dir, capture);
  const other = await stageObject(dir, { ...capture, bodyText: capture.bodyText.replace("42", "43") });
  db.prepare("INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at) VALUES ('r','{}','test','success',?,?)")
    .run(time, time);
  db.prepare(`INSERT INTO yahoo_captures
    (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,fetched_at,http_status,
     content_type,byte_length,digest,body_text,redacted_paths_json)
    VALUES ('r','c','task','quote','symbol:AAPL','quote','GET','fixture','/','{}',?,200,'application/json',?,?,'','[]')`)
    .run(time, original.bytes, original.digest);
  assert.throws(() => freezeInput(db, ["r"]), /reference/i);
  db.prepare("INSERT INTO yahoo_objects VALUES (?,?,?,?,?)").run(other.digest, other.bytes, other.kind, dir, time);
  db.prepare("INSERT INTO yahoo_capture_refs VALUES ('r','c',?,0,1,?)").run(other.digest, time);
  assert.throws(() => freezeInput(db, ["r"]), /digest/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM yahoo_inputs").get().n, 0);
});

test("summary_chart_series_replay_is_deterministic", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-projection-full-"));
  try {
    const root = resolve(tmp, "objects-root");
    const dbPath = resolve(tmp, "projection.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    db.prepare("INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run("run", "{}", "test", "running", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    const summaryBody = {
      quoteSummary: { result: [{
        price: { symbol: "AAPL", longName: "Apple Inc.", currency: "USD", exchangeName: "NMS" },
        assetProfile: { sector: "Technology", industry: "Consumer Electronics", longBusinessSummary: "Devices", fullTimeEmployees: 100000, website: "https://apple.example" },
        financialData: { targetMeanPrice: 200, recommendationKey: "buy", numberOfAnalystOpinions: 30, targetHighPrice: 220, targetLowPrice: 150 },
        defaultKeyStatistics: { sharesShort: 1000, dateShortInterest: 1700000000, sharesShortPriorMonth: 900, shortRatio: 2.5, shortPercentOfFloat: 0.01, sharesPercentSharesOut: 0.02 },
        majorHoldersBreakdown: { institutionsPercentHeld: 0.6, insidersPercentHeld: 0.1, institutionsFloatPercentHeld: 0.7, institutionsCount: 100 },
        institutionOwnership: { ownershipList: [{ reportDate: { raw: 1700000000 }, organization: "Vanguard", pctHeld: 0.1, position: 100, value: 1000 }] },
        fundOwnership: { ownershipList: [{ reportDate: { raw: 1700000000 }, organization: "ARK", pctHeld: 0.05, position: 50, value: 500, pctChange: 0.01 }] },
        insiderTransactions: { transactions: [{ startDate: { raw: 1700000000 }, filerName: "CEO", filerRelation: "CEO", transactionText: "Buy", shares: { raw: 10 }, value: { raw: 100 }, ownership: "D" }] },
        upgradeDowngradeHistory: { history: [{ epochGradeDate: 1700000000, firm: "Firm", fromGrade: "Hold", toGrade: "Buy", action: "up", priceTargetAction: "up", currentPriceTarget: 200, priorPriceTarget: 180 }] },
        earningsTrend: { trend: [{ period: "0q", endDate: "2026-03-31", earningsEstimate: { avg: 1, low: 0.9, high: 1.1, growth: 0.1, numberOfAnalysts: 20 }, revenueEstimate: { avg: 100, low: 90, high: 110, growth: 0.1 }, epsTrend: { current: 1, "7daysAgo": 0.9, "30daysAgo": 0.8, "60daysAgo": 0.7, "90daysAgo": 0.6 }, epsRevisions: { upLast7days: 1, upLast30days: 2, downLast7Days: 0, downLast30days: 0 } }] },
        recommendationTrend: { trend: [{ period: "0m", strongBuy: 5, buy: 10, hold: 3, sell: 1, strongSell: 0 }] },
        calendarEvents: { earnings: { earningsDate: [1800000000], earningsCallDate: [1800003600], isEarningsDateEstimate: true }, exDividendDate: 1800086400, dividendDate: 1800172800 },
      }] },
    };
    const chartBody = { chart: { result: [{ meta: { symbol: "AAPL", currency: "USD", dataGranularity: "1d" }, timestamp: [1704153600, 1704240000], indicators: { quote: [{ open: [10, 11], high: [12, 13], low: [9, 10], close: [11, 12], volume: [100, 200] }] } }] } };
    const seriesBody = { timeseries: { result: [{ meta: { symbol: ["AAPL"], type: ["EQT07_12M"], currencyCode: ["USD"] }, EQT07_12M: [{ asOfDate: "2024-09-30", periodType: "12M", currencyCode: "USD", reportedValue: { raw: 100 }, restatedValue: { raw: 101 } }] }] } };
    const rows = [
      ["c-summary", "summary", "symbol:AAPL", "modules:1", summaryBody, { modules: Object.keys(summaryBody.quoteSummary.result[0]).join(",") }],
      ["c-chart", "chart", "symbol:AAPL", "history:1d", chartBody, { interval: "1d", period1: "0", period2: "1797984000" }],
      ["c-series", "series", "symbol:AAPL", "history:EQT07_12M", seriesBody, { type: "EQT07_12M", period1: "0", period2: "1797984000" }],
    ] as const;
    for (const [index, [id, dataset, scopeKey, variant, body, query]] of rows.entries()) {
      const text = JSON.stringify(body);
      const capture: Capture = {
        id, taskKey: `task-${id}`, dataset, scopeKey, variant, method: "GET", host: "query1.finance.yahoo.com", path: `/fixture/${dataset}`,
        query: query as Record<string, string>, body: null, fetchedAt: "2026-12-23T00:00:00.000Z", status: 200, contentType: "application/json",
        byteLength: Buffer.byteLength(text), digest: "fixture", bodyText: text, redactedPaths: [], leaves: [], dynamic: false, error: null,
      };
      const ref = await stageObject(root, capture);
      db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
        .run(ref.digest, ref.bytes, ref.kind, root, new Date().toISOString());
      db.prepare(`INSERT INTO yahoo_captures
        (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run("run", id, capture.taskKey, dataset, scopeKey, variant, "GET", capture.host, capture.path, JSON.stringify(query), null, capture.fetchedAt, 200, "application/json", ref.bytes, ref.digest, "", "[]", 0, null);
      db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
        .run("run", id, ref.digest, 0, index + 1, new Date().toISOString());
    }
    const first = await project(db, "run", "symbol:AAPL");
    assert.equal(first.status, "complete");
    const snapshot = () => ({
      ratios: db.prepare("SELECT metric,as_of,value FROM ratios ORDER BY metric,as_of").all(),
      dividends: db.prepare("SELECT ex_date,amount FROM dividends ORDER BY ex_date").all(),
      holders: db.prepare("SELECT owner_name,shares_held FROM holders ORDER BY owner_name").all(),
      funds: db.prepare("SELECT owner_name,pct_held FROM fund_holders ORDER BY owner_name").all(),
      events: db.prepare("SELECT event_type,event_date FROM company_events ORDER BY event_type").all(),
      earnings: db.prepare("SELECT period_end,period_label,eps_estimate FROM earnings_trend ORDER BY period_end").all(),
      recs: db.prepare("SELECT period_label,buy FROM recommendation_trend ORDER BY period_label").all(),
      shorts: db.prepare("SELECT as_of,shares_short FROM short_interest").all(),
      insiders: db.prepare("SELECT insider_name,transaction_text FROM insider_transactions ORDER BY insider_name").all(),
      actions: db.prepare("SELECT firm,to_grade FROM analyst_actions ORDER BY firm").all(),
      bars: db.prepare("SELECT trade_date,close FROM daily_bars ORDER BY trade_date").all(),
      financials: db.prepare("SELECT period_end,value,value_basis FROM financial_statements ORDER BY period_end").all(),
      versions: db.prepare("SELECT entity_key,value_text,flags_json FROM yahoo_versions ORDER BY entity_key").all(),
    });
    const before = snapshot();
    assert.equal((before.bars as any[]).length, 2);
    assert.equal((before.financials as any[])[0].value_basis, "restated");
    assert.equal((before.funds as any[]).length, 1);
    assert.equal((before.events as any[]).length, 4);
    assert.equal((before.versions as any[]).length, 1);
    assert.equal((await project(db, "run", "symbol:AAPL")).status, "complete");
    assert.deepEqual(snapshot(), before);
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("frozen_input_binds_library_and_excludes_evidence", async () => {
  const { mkdtempSync: mk, rmSync: rm } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { resolve } = await import("node:path");
  const { openDatabase } = await import("../src/storage/database.js");
  const { applySqliteMigrations, loadSqliteMigrations } = await import("../src/storage/migrations.js");
  const tmp = mk(resolve(tmpdir(), "yahoo-v6-input-"));
  try {
    const inputIds: string[] = [];
    for (const name of ["a", "b"]) {
      const conn = openDatabase(resolve(tmp, `${name}.db`));
      applySqliteMigrations(conn, loadSqliteMigrations());
      const db = conn.db;
      db.prepare("INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at) VALUES (?,?,?,?,?,?)")
        .run("run", "{}", "test", "success", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
      const body = JSON.stringify({ ok: true });
      const cap = captureForInput("c1", "quote", body);
      const ref = await stageObject(resolve(tmp, `${name}-objects`), cap);
      db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
        .run(ref.digest, ref.bytes, ref.kind, resolve(tmp, `${name}-objects`), new Date().toISOString());
      db.prepare(`INSERT INTO yahoo_captures
        (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run("run", "c1", "task", "quote", "symbol:AAPL", "quote", "GET", "query1.finance.yahoo.com", "/v7/finance/quote", "{}", null, cap.fetchedAt, 200, "application/json", ref.bytes, ref.digest, "", "[]", 0, null);
      db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
        .run("run", "c1", ref.digest, 0, 1, new Date().toISOString());
      const errorRef = await stageObject(resolve(tmp, `${name}-objects`), { ...cap, id: "c-error", status: 404, bodyText: "not found", byteLength: 9 });
      db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
        .run(errorRef.digest, errorRef.bytes, errorRef.kind, resolve(tmp, `${name}-objects`), new Date().toISOString());
      db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
        .run("run", "c-error", errorRef.digest, 0, 2, new Date().toISOString());
      inputIds.push(freezeInput(db, ["run"]).id);
      conn.close();
    }
    assert.notEqual(inputIds[0], inputIds[1]);
    const conn = openDatabase(resolve(tmp, "a.db"));
    const input = freezeInput(conn.db, ["run"]);
    assert.deepEqual(input.objects.map((object) => object.captureId), ["c1"]);
    conn.close();
  } finally {
    rm(tmp, { recursive: true, force: true });
  }
});

function captureForInput(id: string, dataset: string, body: string): Capture {
  return {
    id, taskKey: "task", dataset, scopeKey: "symbol:AAPL", variant: "quote", method: "GET",
    host: "query1.finance.yahoo.com", path: "/fixture", query: {}, body: null,
    fetchedAt: "2026-12-23T00:00:00.000Z", status: 200, contentType: "application/json",
    byteLength: Buffer.byteLength(body), digest: "fixture", bodyText: body,
    redactedPaths: [], leaves: [], dynamic: false, error: null,
  };
}
