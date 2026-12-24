import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { checkWarehouse, buildWarehouse, queryWarehouse } from "../src/quant/warehouse.js";
import { freezeInput } from "../src/storage/yahoo-input.js";
import { stageObject } from "../src/storage/yahoo-objects.js";
import type { Capture } from "../src/providers/yahoo-contracts.js";

function makeCapture(id: string, dataset: string, scopeKey: string, variant: string, body: unknown, query: Record<string, string> = {}): Capture {
  const text = JSON.stringify(body);
  return {
    id,
    taskKey: `task-${id}`,
    dataset,
    scopeKey,
    variant,
    method: "GET",
    host: "query1.finance.yahoo.com",
    path: `/fixture/${dataset}`,
    query,
    body: null,
    fetchedAt: "2026-12-23T00:00:00.000Z",
    status: 200,
    contentType: "application/json",
    byteLength: Buffer.byteLength(text),
    digest: createHash("sha256").update(text).digest("hex"),
    bodyText: text,
    redactedPaths: [],
    leaves: [],
    dynamic: false,
    error: null,
  };
}

test("required_analytics_is_preflighted", async (t) => {
  if (process.env.REQUIRE_WAREHOUSE_TESTS !== "1" && !(await checkWarehouse())) {
    t.skip("optional warehouse runtime unavailable");
    return;
  }
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-warehouse-"));
  const previousDb = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  const previousRoot = process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT;
  const previousPython = process.env.YAHOO_STOCK_MCP_PYTHON;
  try {
    const dbPath = resolve(tmp, "warehouse.db");
    const objectRoot = resolve(tmp, "objects");
    const warehouseRoot = resolve(tmp, "warehouse");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    db.prepare(
      `INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('run','{}','test','success','2026-12-23T00:00:00Z','2026-12-23T00:00:00Z')`
    ).run();
    const captures: Capture[] = [
      makeCapture("chart", "chart", "symbol:AAPL", "history:1d", {
        chart: { result: [{ meta: { symbol: "AAPL", currency: "USD" }, timestamp: [1704153600, 1704240000],
          indicators: { quote: [{ open: [10, 11], high: [12, 13], low: [9, 10], close: [11, 12], volume: [100, 200] }] } }] },
      }, { interval: "1d" }),
      makeCapture("options", "options", "symbol:AAPL", "root", {
        optionChain: { result: [{ underlyingSymbol: "AAPL", quote: { currency: "USD" }, options: [{ expirationDate: 1737072000,
          calls: [{ contractSymbol: "AAPL250117C00010000", strike: 100, lastPrice: 5, bid: 4.9, ask: 5.1, volume: 10, openInterest: 50, impliedVolatility: 0.3, inTheMoney: true, currency: "USD" }],
          puts: [{ contractSymbol: "AAPL250117P00010000", strike: 100, lastPrice: 4, bid: 3.9, ask: 4.1, volume: 8, openInterest: 40, impliedVolatility: 0.31, inTheMoney: false, currency: "USD" }] }] }] },
      }),
      makeCapture("financials", "series", "symbol:AAPL", "history:annualTotalRevenue", {
        timeseries: { result: [{ meta: { symbol: ["AAPL"], currencyCode: ["USD"] }, annualTotalRevenue: [
          { asOfDate: "2024-09-30", periodType: "12M", currencyCode: "USD", reportedValue: { raw: 100 }, restatedValue: { raw: 101 } },
        ] }] },
      }, { type: "annualTotalRevenue" }),
      {
        ...makeCapture("options-later", "options", "symbol:AAPL", "root", {
          optionChain: { result: [{ underlyingSymbol: "AAPL", quote: { currency: "USD" }, options: [{ expirationDate: 1737072000,
            calls: [{ contractSymbol: "AAPL250117C00010000", strike: 100, lastPrice: 5, bid: 4.9, ask: 5.1, volume: 11, openInterest: 50, impliedVolatility: 0.3, inTheMoney: true, currency: "USD" }],
            puts: [{ contractSymbol: "AAPL250117P00010000", strike: 100, lastPrice: 4, bid: 3.9, ask: 4.1, volume: 9, openInterest: 40, impliedVolatility: 0.31, inTheMoney: false, currency: "USD" }] }] }] },
        }),
        fetchedAt: "2026-12-23T00:10:00.000Z",
      },
    ];
    for (const [index, capture] of captures.entries()) {
      const ref = await stageObject(objectRoot, capture);
      db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
        .run(ref.digest, ref.bytes, ref.kind, objectRoot, new Date().toISOString());
      db.prepare(
        `INSERT INTO yahoo_captures
         (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,
          fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run("run", capture.id, capture.taskKey, capture.dataset, capture.scopeKey, capture.variant,
        capture.method, capture.host, capture.path, JSON.stringify(capture.query), null, capture.fetchedAt,
        capture.status, capture.contentType, capture.byteLength, capture.digest, "", "[]", 0, null);
      db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
        .run("run", capture.id, ref.digest, 0, index + 1, new Date().toISOString());
    }
    db.prepare(
      `INSERT INTO yahoo_member_versions(id,run_id,scope_key,raw_unique,total,matched,member_complete,rank_complete,gaps_json,created_at)
       VALUES ('mv','run','universe:US',1,1,1,1,0,'[]','2026-12-23T00:00:00Z')`
    ).run();
    db.prepare(
      `INSERT INTO yahoo_members(version_id,id,symbol,market,exchange,asset,first_seen,valid_until)
       VALUES ('mv','AAPL','AAPL','US','NMS','EQUITY',1700000000000,NULL)`
    ).run();
    const input = freezeInput(db, ["run"]);
    assert.equal(input.objects.length, 4);
    conn.close();

    process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
    process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT = warehouseRoot;
    delete process.env.YAHOO_STOCK_MCP_PYTHON;
    assert.equal(await checkWarehouse(), true);
    const built = await buildWarehouse(input.id);
    assert.equal(built.status, "complete", built.reasons.join("; "));

    const asOfMs = Date.parse("2026-12-23T00:00:00Z");
    const common = { market: "US", fromMs: 0, toMs: 9_999_999_999_999, asOfMs };
    const daily = await queryWarehouse(built.id, { ...common, query: "daily" });
    assert.equal((daily.rows as any[]).length, 2);
    assert.equal((daily.rows as any[])[0].close, 11);
    const financials = await queryWarehouse(built.id, { ...common, query: "financials" });
    assert.equal((financials.rows as any[])[0].value, "101");
    const options = await queryWarehouse(built.id, { ...common, query: "options" });
    assert.equal((options.rows as any[]).length, 2);
    const laterOptions = await queryWarehouse(built.id, {
      ...common, asOfMs: Date.parse("2026-12-23T00:20:00Z"), query: "options",
    });
    assert.equal((laterOptions.rows as any[]).length, 2);
    assert.deepEqual((laterOptions.rows as any[]).map((row) => row.volume).sort((a, b) => a - b), [9, 11]);
    assert.ok((laterOptions.rows as any[]).every((row) => row.expiryVolume === 20));
    assert.ok((laterOptions.rows as any[]).every((row) => row.expiryQuoteCoverage === 1));
    const members = await queryWarehouse(built.id, { ...common, query: "members" });
    assert.equal((members.rows as any[])[0].symbol, "AAPL");
    const latest = await queryWarehouse("latest", { ...common, query: "members", requireLatest: true });
    assert.equal(latest.state, "complete");
    assert.equal(latest.latestState, "ready");
    const readerDb = openDatabase(dbPath);
    try {
      const reader = readerDb.db.prepare(
        "SELECT generation_id,released_at FROM yahoo_generation_readers WHERE generation_id = ? ORDER BY created_at DESC LIMIT 1"
      ).get(built.id) as any;
      assert.equal(reader.generation_id, built.id);
      assert.ok(reader.released_at);
    } finally {
      readerDb.close();
    }

    const rebuilt = await buildWarehouse(input.id, "gen-reuse");
    assert.equal(rebuilt.status, "complete", rebuilt.reasons.join("; "));
    assert.equal(rebuilt.id, "gen-reuse");
    const resumed = await buildWarehouse(input.id, "gen-reuse");
    assert.equal(resumed.status, "complete");
    assert.equal(resumed.id, "gen-reuse");
    const rebuildDb = openDatabase(dbPath);
    try {
      const stored = rebuildDb.db.prepare("SELECT manifest_json FROM yahoo_warehouse_manifests WHERE generation_id = ?").get(rebuilt.id) as any;
      const manifest = JSON.parse(String(stored.manifest_json));
      assert.ok(manifest.partitions.length > 0);
      assert.ok(manifest.partitions.every((partition: any) => partition.reused === true));
      rebuildDb.db.prepare("INSERT INTO yahoo_generation_jobs(job_id,input_id,state,created_at) VALUES (?,?,?,?)")
        .run("pending-job", input.id, "staged", new Date().toISOString());
    } finally {
      rebuildDb.close();
    }

    const generationRoot = join(warehouseRoot, "generations", built.id);
    const notReady = await queryWarehouse("latest", { ...common, query: "members", requireLatest: true });
    assert.equal(notReady.state, "not_ready");
    assert.equal((notReady.rows as any[]).length, 0);

    const parquet = readdirSync(generationRoot, { recursive: true })
      .map(String)
      .find((name) => name.endsWith(".parquet"));
    assert.ok(parquet);
    const tamperedPath = join(generationRoot, parquet);
    const tampered = readFileSync(tamperedPath);
    tampered[0] ^= 0xff;
    writeFileSync(tamperedPath, tampered);
    await assert.rejects(queryWarehouse(built.id, { ...common, query: "daily" }), /digest mismatch/);

    process.env.YAHOO_STOCK_MCP_PYTHON = resolve(tmp, "missing-python");
    assert.equal(await checkWarehouse(), false);
    const resumedCommitted = await buildWarehouse(input.id, built.id);
    assert.equal(resumedCommitted.status, "complete");
    const unavailable = await buildWarehouse(input.id, "new-failed-job");
    assert.equal(unavailable.status, "failed");
    assert.match(unavailable.reasons.join(" "), /runtime unavailable/);
  } finally {
    if (previousDb === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previousDb;
    if (previousRoot === undefined) delete process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT;
    else process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT = previousRoot;
    if (previousPython === undefined) delete process.env.YAHOO_STOCK_MCP_PYTHON;
    else process.env.YAHOO_STOCK_MCP_PYTHON = previousPython;
    rmSync(tmp, { recursive: true, force: true });
  }
});
