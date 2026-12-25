import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { checkWarehouse, buildWarehouse, queryWarehouse, runWorker, warehouseJobActive } from "../src/quant/warehouse.js";
import { freezeInput, inputIdFor } from "../src/storage/yahoo-input.js";
import { recordVersion } from "../src/services/yahoo-quality.js";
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

async function persistCaptures(db: ReturnType<typeof openDatabase>["db"], objectRoot: string, runId: string, captures: Capture[]) {
  for (const [index, capture] of captures.entries()) {
    const ref = await stageObject(objectRoot, capture);
    db.prepare("INSERT OR IGNORE INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
      .run(ref.digest, ref.bytes, ref.kind, objectRoot, new Date().toISOString());
    db.prepare(
      `INSERT INTO yahoo_captures
       (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,
        fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(runId, capture.id, capture.taskKey, capture.dataset, capture.scopeKey, capture.variant,
      capture.method, capture.host, capture.path, JSON.stringify(capture.query), null, capture.fetchedAt,
      capture.status, capture.contentType, capture.byteLength, capture.digest, "", "[]", 0, null);
    db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
      .run(runId, capture.id, ref.digest, 0, index + 1, new Date().toISOString());
  }
}

warehouseTest(
  "required_analytics_is_preflighted",
  async (dbPath, warehouseRoot) => {
    const objectRoot = dbPath + "-objects";
    const conn = openDatabase(dbPath);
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
        timeseries: { result: [{ meta: { symbol: ["AAPL"], type: ["annualTotalRevenue"], currencyCode: ["USD"] }, annualTotalRevenue: [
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
    await persistCaptures(db, objectRoot, "run", captures);
    db.prepare(
      `INSERT INTO yahoo_member_versions(id,run_id,scope_key,raw_unique,total,matched,member_complete,rank_complete,gaps_json,created_at)
       VALUES ('mv','run','universe:US',1,1,1,1,0,'[]','2026-12-23T00:00:00Z')`
    ).run();
    db.prepare(
      `INSERT INTO yahoo_members(version_id,id,symbol,market,exchange,asset,first_seen,valid_until)
       VALUES ('mv','AAPL','AAPL','US','NMS','EQUITY',1700000000000,NULL)`
    ).run();
    const series = captures.find(c => c.id === "financials")!;
    for (const [basis, value] of [["reported", 100], ["restated", 101]] as const) {
      db.prepare(`INSERT INTO yahoo_observations
        (run_id,capture_id,symbol,series_key,as_of_date,period,currency,basis,value,identity_key,is_backfill,fetched_at)
        VALUES ('run',?,'AAPL','annualTotalRevenue','2024-09-30','12M','USD',?,?,?,0,?)`)
        .run(series.id, basis, value, basis, series.fetchedAt);
      recordVersion(db, {
        entityKey: ["AAPL", series.path, "annualTotalRevenue", "2024-09-30", "12M", "USD", basis].join("|"),
        revision: series.digest, value: String(value), observedAt: Date.parse(series.fetchedAt),
        availableAt: Date.parse(series.fetchedAt),
      });
    }
    const input = freezeInput(db, ["run"]);
    assert.equal(input.versions.length, 2);
    assert.equal(input.objects.length, 4);
    conn.close();

    assert.equal(await checkWarehouse(), true);
    const built = await buildWarehouse(input.id);
    assert.equal(built.status, "complete", built.reasons.join("; "));

    const asOfMs = Date.parse("2026-12-23T00:00:00Z");
    const common = { market: "US", fromMs: 0, toMs: 9_999_999_999_999, asOfMs };
    const daily = await queryWarehouse(built.id, { ...common, query: "daily" });
    assert.equal((daily.rows as any[]).length, 2);
    assert.equal((daily.rows as any[])[0].close, 11);
    const financials = await queryWarehouse(built.id, { ...common, query: "financials" });
    assert.deepEqual((financials.rows as any[]).map(row => [row.valueBasis, row.value]).sort(),
      [["reported", "100"], ["restated", "101"]]);
    const options = await queryWarehouse(built.id, { ...common, query: "options" });
    assert.equal((options.rows as any[]).length, 2);
    const laterOptions = await queryWarehouse(built.id, {
      ...common, asOfMs: Date.parse("2026-12-23T00:20:00Z"), query: "options", expectedCount: 2,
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

    process.env.YAHOO_STOCK_MCP_PYTHON = resolve(warehouseRoot, "missing-python");
    assert.equal(await checkWarehouse(), false);
    const resumedCommitted = await buildWarehouse(input.id, built.id);
    assert.equal(resumedCommitted.status, "complete");
    const unavailable = await buildWarehouse(input.id, "new-failed-job");
    assert.equal(unavailable.status, "failed");
    assert.match(unavailable.reasons.join(" "), /runtime unavailable/);
  }
);

function warehouseTest(name: string, run: (dbPath: string, root: string) => Promise<void>) {
  test(name, async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "yahoo-v6-increment-"));
    const dbPath = join(tmp, "test.db");
    const root = join(tmp, "warehouse");
    const env = { ...process.env };
    try {
      process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
      process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT = root;
      // Honor the explicitly selected isolated runtime, including Python-free installations.
      const conn = openDatabase(dbPath);
      try {
        applySqliteMigrations(conn, loadSqliteMigrations());
      } finally {
        conn.close();
      }
      if (process.env.REQUIRE_WAREHOUSE_TESTS !== "1" && !(await checkWarehouse())) {
        t.skip("optional warehouse runtime unavailable");
        return;
      }
      await run(dbPath, root);
    } finally {
      for (const key of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_WAREHOUSE_ROOT", "YAHOO_STOCK_MCP_PYTHON"]) {
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key];
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

function bar(symbol: string, close: number, fetchedAt: string): Capture {
  return {
    ...makeCapture(symbol, "chart", "symbol:" + symbol, "history:1d", {
      chart: { result: [{ meta: { symbol, currency: "USD", exchangeName: "NMS" }, timestamp: [1704205800],
        indicators: { quote: [{ open: [10], high: [30], low: [9], close: [close], volume: [100] }] } }] },
    }, { interval: "1d" }),
    fetchedAt,
  };
}

async function freezeRun(dbPath: string, runId: string, captures: Capture[]) {
  const conn = openDatabase(dbPath);
  try {
    conn.db.prepare(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES (?,'{}','test','success',?,?)`).run(runId, captures[0].fetchedAt, captures[0].fetchedAt);
    await persistCaptures(conn.db, dbPath + "-objects", runId, captures);
    return freezeInput(conn.db, [runId]).id;
  } finally {
    conn.close();
  }
}

warehouseTest("same-month subset increments preserve both symbols and historical versions", async (dbPath) => {
  const t1 = "2024-01-02T21:01:00Z", t2 = "2024-01-03T21:01:00Z", t3 = "2024-01-04T21:01:00Z";
  const inputs = [
    await freezeRun(dbPath, "initial", [bar("AAPL", 11, t1), bar("MSFT", 20, t1)]),
    await freezeRun(dbPath, "apple", [bar("AAPL", 12, t2)]),
    await freezeRun(dbPath, "microsoft", [bar("MSFT", 21, t3)]),
  ];
  for (const [i, input] of inputs.entries()) {
    const result = await buildWarehouse(input, "gen-" + i);
    assert.equal(result.status, "complete", result.reasons.join(" "));
  }
  async function prices(generation: string, at: string) {
    const page = await queryWarehouse(generation, { query: "daily", market: "US", asOfMs: Date.parse(at) });
    return (page.rows as any[]).map(row => [row.symbol, row.close]);
  }
  assert.deepEqual(await prices("gen-2", t3), [["AAPL", 12], ["MSFT", 21]]);
  assert.deepEqual(await prices("gen-2", t2), [["AAPL", 12], ["MSFT", 20]]);
  assert.deepEqual(await prices("gen-2", t1), [["AAPL", 11], ["MSFT", 20]]);
  assert.deepEqual(await prices("gen-1", t3), [["AAPL", 12], ["MSFT", 20]]);
  assert.deepEqual(await prices("gen-0", t3), [["AAPL", 11], ["MSFT", 20]]);
});

warehouseTest("unsafe job IDs cannot remove staging siblings or generations", async (_, root) => {
  const staging = join(root, ".staging");
  const generations = join(root, "generations");
  for (const dir of [staging, generations]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "keep"), "untouched");
  }
  for (const id of [".", "..", "../other", "a/b", "a\\b", "a:b", "latest", "job.", "", "  "]) {
    const result = await buildWarehouse("absent", id);
    assert.equal(result.status, "failed");
    for (const dir of [staging, generations]) assert.ok(existsSync(join(dir, "keep")), id);
    assert.match(result.reasons.join(" "), /invalid warehouse job id/);
    await assert.rejects(runWorker("build", id, "absent"), /invalid warehouse job id/);
  }
});

warehouseTest("failed jobs leave pre-existing and symlinked directories alone", async (dbPath, root) => {
  const input = await freezeRun(dbPath, "one", [bar("AAPL", 11, "2024-01-03T21:01:00Z")]);
  const staging = join(root, ".staging");
  const other = join(root, "unrelated");
  mkdirSync(join(staging, "occupied"), { recursive: true });
  writeFileSync(join(staging, "occupied", "keep"), "safe");
  assert.equal((await buildWarehouse(input, "occupied")).status, "failed");
  assert.equal(readFileSync(join(staging, "occupied", "keep"), "utf8"), "safe");
  mkdirSync(other);
  symlinkSync(other, join(root, "generations"), "junction");
  assert.equal((await buildWarehouse(input, "escape")).status, "failed");
  assert.deepEqual(readdirSync(other), []);
  assert.deepEqual(readdirSync(staging), ["occupied"]);
});

warehouseTest("publication rollback cleans only this job and permits retry", async (dbPath, root) => {
  const input = await freezeRun(dbPath, "one", [bar("AAPL", 11, "2024-01-03T21:01:00Z")]);
  const previous = await buildWarehouse(input, "previous");
  assert.equal(previous.status, "complete", previous.reasons.join(" "));
  const writer = openDatabase(dbPath);
  try {
    writer.db.exec(`CREATE TRIGGER abort_publish BEFORE INSERT ON yahoo_generations
      WHEN NEW.id='retry' BEGIN SELECT RAISE(ABORT,'forced rollback'); END`);
  } finally {
    writer.close();
  }
  const failed = await buildWarehouse(input, "retry");
  assert.equal(failed.status, "failed");
  assert.match(failed.reasons.join(" "), /forced rollback/);
  assert.deepEqual(readdirSync(join(root, "generations")), ["previous"]);
  assert.deepEqual(readdirSync(join(root, ".staging")), []);
  assert.equal((await queryWarehouse("latest", { query: "daily" })).generationId, "previous");
  const recovery = openDatabase(dbPath);
  try {
    recovery.db.exec("DROP TRIGGER abort_publish");
  } finally {
    recovery.close();
  }
  const retry = await buildWarehouse(input, "retry");
  assert.equal(retry.status, "complete", retry.reasons.join(" "));
});

test("input IDs use locale-independent ordering for mixed Yahoo series and tied capture keys", () => {
  const obj = {
    captureId: "c1", runId: "run-1", digest: createHash("sha256").update('{"ok":true}').digest("hex"),
    seq: 1, dataset: "quote",
  };
  const quality = ["EQ001_12M", "EQ001A_3M", "annualAccountsPayable", "shares_out", "quarterlyRevenue"]
    .map(seriesKey => ({
      runId: "run-1", symbol: "AAPL", seriesKey, status: "verified", httpStatus: 200,
      checkedAt: "2026-01-01T00:00:00Z", historyEnd: null,
    }));
  assert.equal(inputIdFor("lib-1", 1, [obj], [], quality), "51744a85083d75c11c219ea432ea6264");
  const other = { ...obj, runId: "run-2" };
  assert.equal(inputIdFor("lib-1", 1, [other, obj], [], quality.toReversed()),
    inputIdFor("lib-1", 1, [obj, other], [], quality));
});

warehouseTest("Node freezes mixed series and tied captures for strict Python verification", async (dbPath) => {
  const conn = openDatabase(dbPath);
  let inputId: string;
  try {
    for (const run of ["run-z", "run-A"]) {
      conn.db.prepare(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
        VALUES (?,'{}','test','success','2026-01-01','2026-01-01')`).run(run);
      await persistCaptures(conn.db, dbPath + "-objects", run, [bar("AAPL", 11, "2024-01-03T21:01:00Z")]);
      for (const key of ["EQ001_12M", "EQ001A_3M", "annualAccountsPayable", "shares_out", "季度", "𠀀", "Ｚ"]) {
        conn.db.prepare(`INSERT INTO yahoo_field_capabilities
          (run_id,symbol,series_key,status,checked_at,http_status) VALUES (?,'AAPL',?,'verified','2026-01-01',200)`)
          .run(run, key);
      }
    }
    inputId = freezeInput(conn.db, ["run-z", "run-A"]).id;
    assert.equal(freezeInput(conn.db, ["run-A", "run-z"]).id, inputId);
  } finally {
    conn.close();
  }
  const result = await buildWarehouse(inputId, "mixed-series");
  assert.equal(result.status, "complete", result.reasons.join(" "));
  const writer = openDatabase(dbPath);
  try {
    writer.db.prepare("UPDATE yahoo_inputs SET quality_json = '[]' WHERE id = ?").run(inputId);
  } finally {
    writer.close();
  }
  const rejected = await buildWarehouse(inputId, "tampered-series");
  assert.equal(rejected.status, "failed");
  assert.match(rejected.reasons.join(" "), /input manifest id mismatch/);
});

warehouseTest("option pagination covers every contract once across the 500-row boundary", async (dbPath) => {
  const contracts = Array.from({ length: 517 }, (_, i) => "AAPL270115C" + String(i + 1).padStart(8, "0"));
  const input = await freezeRun(dbPath, "chain", [
    makeCapture("chain", "options", "symbol:AAPL", "root", {
      optionChain: { result: [{ underlyingSymbol: "AAPL", quote: { currency: "USD" }, options: [{
        expirationDate: 1800057600,
        calls: contracts.map((contractSymbol, i) => ({ contractSymbol, strike: i + 1, volume: 1 })).reverse(),
      }] }] },
    }),
  ]);
  const built = await buildWarehouse(input, "chain");
  assert.equal(built.status, "complete", built.reasons.join(" "));
  const request = { query: "options", limit: 500 };
  const first = await queryWarehouse(built.id, request);
  assert.ok(first.nextCursor);
  const second = await queryWarehouse(built.id, { ...request, cursor: first.nextCursor });
  assert.equal(second.nextCursor, null);
  const rows = [...first.rows as any[], ...second.rows as any[]];
  assert.equal(new Set(rows.map(row => row.contract)).size, contracts.length);
  assert.deepEqual(rows.map(row => row.contract), contracts);
  assert.ok(rows.every(row => row.expiryVolume === contracts.length));
});

warehouseTest("strict queries exclude incomplete bars and financials without frozen evidence", async (dbPath) => {
  const chart = makeCapture("chart", "chart", "symbol:AAPL", "history:1d", {
    chart: { result: [{ meta: { symbol: "AAPL", currency: "USD", dataGranularity: "1d" },
      timestamp: [1704153600, 1704240000, 1704326400], indicators: {
        quote: [{ open: [90, null, 93], high: [110, 111, 112], low: [80, 81, 82], close: [100, 101, 102] }],
        adjclose: [{ adjclose: [80, 81, 82] }],
      } }] },
  }, { interval: "1d", period1: "1704153600", period2: "1704326400" });
  const series = makeCapture("series", "series", "symbol:AAPL", "history:EQT07_12M", {
    timeseries: { result: [{ meta: { symbol: ["AAPL"], type: ["EQT07_12M"] }, EQT07_12M: [
      { asOfDate: "2024-09-30", periodType: "12M", dataIdV2: "EQT07", currencyCode: "USD", reportedValue: { raw: 100 } },
    ] }] },
  }, { type: "EQT07_12M" });
  const input = await freezeRun(dbPath, "strict", [chart, series]);
  const built = await buildWarehouse(input, "strict");
  assert.equal(built.status, "complete", built.reasons.join(" "));
  const daily = await queryWarehouse(built.id, { query: "daily" });
  assert.deepEqual((daily.rows as any[]).map(row => [row.close, row.adjustedClose, row.adjustment]),
    [[100, 80, "price_return_unadjusted"]]);
  assert.deepEqual((await queryWarehouse(built.id, { query: "financials" })).rows, []);
});

warehouseTest("requireLatest checks frozen inputs across runs even when counters decrease", async (dbPath) => {
  const t1 = "2024-01-02T21:01:00Z", t2 = "2024-01-03T21:01:00Z";
  const first = await freezeRun(dbPath, "first", [bar("AAPL", 11, t1), bar("MSFT", 20, t1)]);
  assert.equal((await buildWarehouse(first, "first")).status, "complete");
  const request = { query: "daily", requireLatest: true };
  const second = await freezeRun(dbPath, "second", [bar("AAPL", 12, t2)]);
  const pending = await queryWarehouse("latest", request);
  assert.equal(pending.state, "not_ready");
  assert.deepEqual(pending.rows, []);
  assert.equal((await buildWarehouse(second, "second")).status, "complete");
  const latest = await queryWarehouse("latest", request);
  assert.equal(latest.latestState, "ready");
  assert.deepEqual((latest.rows as any[]).map(row => row.close), [12, 20]);
  assert.equal((await queryWarehouse("first", request)).state, "not_ready");
  const historical = await queryWarehouse("first", { query: "daily" });
  assert.deepEqual((historical.rows as any[]).map(row => row.close), [11, 20]);
});

warehouseTest("options never fill a partial capture with contracts from earlier rounds", async (dbPath) => {
  function chain(id: string, fetchedAt: string, volumes: number[]) {
    return { ...makeCapture(id, "options", "symbol:AAPL", "root", {
      optionChain: { result: [{ underlyingSymbol: "AAPL", options: [{ expirationDate: 1800057600,
        calls: volumes.map((volume, index) => ({ contractSymbol: "C" + index, strike: index + 1, volume, bid: 1, ask: 2 })),
      }] }] },
    }), fetchedAt };
  }
  const input = await freezeRun(dbPath, "partial", [
    chain("old", "2026-12-23T00:00:00Z", [10, 8]), chain("new", "2026-12-23T01:00:00Z", [11]),
  ]);
  const built = await buildWarehouse(input, "partial");
  assert.equal(built.status, "complete", built.reasons.join(" "));
  const earlier = await queryWarehouse("latest", { query: "options", asOfMs: Date.parse("2026-12-23T00:05:00Z") });
  assert.equal((earlier.rows as any[])[0].expiryVolume, 18);
  assert.equal(earlier.missingCount, 0);
  const latest = await queryWarehouse("latest", { query: "options", limit: 1 });
  assert.equal((latest.rows as any[])[0].expiryVolume, 11);
  assert.equal((latest.rows as any[])[0].captureId, "new");
  assert.equal((latest.rows as any[])[0].expiryQuoteCoverage, null);
  assert.equal(latest.nextCursor, null);
  assert.equal(latest.missingCount, 1);
  assert.ok((latest.gaps as string[]).includes("missing-option-contracts"));
  const known = await queryWarehouse("latest", { query: "options", expectedCount: 2 });
  assert.equal((known.rows as any[])[0].expiryQuoteCoverage, 0.5);
});

warehouseTest("expired jobs can retry on the original database before and after rename", async (dbPath, root) => {
  const input = await freezeRun(dbPath, "one", [bar("AAPL", 11, "2024-01-03T21:01:00Z")]);
  for (const id of ["stopped", "moved"]) {
    const conn = openDatabase(dbPath);
    try {
      conn.db.prepare("INSERT INTO yahoo_generation_jobs VALUES (?,?,'staging','2000-01-01')").run(id, input);
    } finally {
      conn.close();
    }
    const worker = await runWorker("build", id, input);
    if (id === "moved") {
      mkdirSync(join(root, "generations"), { recursive: true });
      renameSync(String(worker.data!.stagingRoot), join(root, "generations", id));
    }
  }
  assert.equal((await buildWarehouse(input, "replacement")).status, "complete");
  const page = await queryWarehouse("latest", { query: "daily", requireLatest: true });
  assert.equal(page.pendingJobs, 0);
  assert.equal(page.latestState, "ready");
  for (const id of ["stopped", "moved"]) {
    const retry = await buildWarehouse(input, id);
    assert.equal(retry.status, "complete", retry.reasons.join(" "));
    assert.equal((await queryWarehouse(id, { query: "daily" })).generationId, id);
  }
});

warehouseTest("aborted preflight stops the worker and skips already cancelled checks", async (dbPath) => {
  if (process.platform === "win32") return;
  const slow = dbPath + ".py";
  writeFileSync(slow, `#!/usr/bin/env python3
import os, subprocess, sys
worker = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(2)"])
open(sys.argv[4] + ".pid", "w").write(str(os.getpid()))
worker.wait()
print('{"state":"complete"}')
`, { mode: 0o700 });
  process.env.YAHOO_STOCK_MCP_PYTHON = slow;
  const controller = new AbortController();
  const pending = checkWarehouse(controller.signal);
  for (let i = 0; i < 100 && !existsSync(dbPath + ".pid"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  const pid = Number(readFileSync(dbPath + ".pid", "utf8"));
  const start = Date.now();
  controller.abort();
  assert.equal(await pending, false);
  assert.ok(Date.now() - start < 1000);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(await checkWarehouse(controller.signal), false);
  assert.equal(Number(readFileSync(dbPath + ".pid", "utf8")), pid);
});

warehouseTest("active ownership prevents takeover and a stale worker cannot overwrite its successor", async (dbPath) => {
  const input = await freezeRun(dbPath, "one", [bar("AAPL", 11, "2024-01-03T21:01:00Z")]);
  const id = "leased";
  const first = buildWarehouse(input, id);
  try {
    assert.equal(warehouseJobActive(id), true);
    assert.equal((await buildWarehouse(input, id)).status, "failed");
    assert.equal(warehouseJobActive(id), true);
    const conn = openDatabase(dbPath);
    try {
      conn.db.prepare("UPDATE yahoo_generation_leases SET expires_at_ms=0 WHERE job_id=?").run(id);
    } finally {
      conn.close();
    }
    assert.equal(warehouseJobActive(id), false);
    const retry = buildWarehouse(input, id);
    assert.equal((await first).status, "failed");
    const result = await retry;
    assert.equal(result.status, "complete", result.reasons.join(" "));
    assert.equal(warehouseJobActive(id), false);
    assert.equal((await queryWarehouse(id, { query: "daily" })).generationId, id);
  } finally {
    await first;
  }
});

warehouseTest("a visible empty expiry reports missing contracts without reviving the previous chain", async (dbPath) => {
  const chain = (id: string, fetchedAt: string, calls: object[]) => ({
    ...makeCapture(id, "options", "symbol:AAPL", "root", {
      optionChain: { result: [{ underlyingSymbol: "AAPL", options: [{ expirationDate: 1800057600, calls, puts: [] }] }] },
    }), fetchedAt,
  });
  const input = await freezeRun(dbPath, "empty", [
    chain("one", "2026-12-23T00:00:00Z", [{ contractSymbol: "A", strike: 10, volume: 8 }]),
    chain("empty", "2026-12-23T01:00:00Z", []),
  ]);
  const built = await buildWarehouse(input, "empty");
  assert.equal(built.status, "complete", built.reasons.join(" "));
  const latest = await queryWarehouse("latest", { query: "options" });
  assert.deepEqual(latest.rows, []);
  assert.equal(latest.missingCount, 1);
  assert.ok((latest.gaps as string[]).includes("missing-option-contracts"));
});

warehouseTest("a foreign manifest at an expired job's path blocks recovery without being moved", async (dbPath, root) => {
  const input = await freezeRun(dbPath, "one", [bar("AAPL", 11, "2024-01-03T21:01:00Z")]);
  const conn = openDatabase(dbPath);
  try {
    conn.db.prepare("INSERT INTO yahoo_generation_jobs VALUES ('stopped',?,'staging','2000-01-01')").run(input);
    conn.db.exec("INSERT INTO yahoo_generation_leases VALUES ('stopped','owner',0)");
  } finally {
    conn.close();
  }
  const final = join(root, "generations", "stopped");
  mkdirSync(final, { recursive: true });
  const foreign = JSON.stringify({ id: "stopped", inputId: input, libraryId: "foreign", owner: "owner" });
  writeFileSync(join(final, "manifest.json"), foreign);
  assert.equal((await buildWarehouse(input, "stopped")).status, "failed");
  assert.equal(readFileSync(join(final, "manifest.json"), "utf8"), foreign);
});
