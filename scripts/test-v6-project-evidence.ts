import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { makeTask, type Capture } from "../src/providers/yahoo-contracts.js";
import { buildWarehouse, checkWarehouse, queryWarehouse } from "../src/quant/warehouse.js";
import { readSeriesPage, recordSeries } from "../src/services/yahoo-backfill.js";
import { project, freezeInput } from "../src/services/yahoo-project.js";
import { readVersions, selectVersion } from "../src/services/yahoo-quality.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { publishObject } from "../src/storage/yahoo-objects.js";

const key = "AAPL|/series|annualTotalAssets|2023-12-31|12M|USD|reported";
const scopeKey = "symbol:AAPL";
const task = makeTask({
  dataset: "series", scopeKey, variant: "assets",
  request: { method: "GET", host: "fixture", path: "/series",
    query: { type: "annualTotalAssets", period1: "0", period2: "1704067200" } },
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "v6-evidence-"));
  const conn = openDatabase(join(root, "test.db"));
  t.after(() => {
    conn.close();
    rmSync(root, { recursive: true, force: true });
  });
  applySqliteMigrations(conn);
  const db = conn.db;
  function add(run: string, day: number, values: number[], seq = 1, raw?: string) {
    const fetchedAt = new Date(Date.UTC(2024, 0, day)).toISOString();
    const id = "c" + seq;
    const bodyText = JSON.stringify({ timeseries: { result: [{
      meta: { symbol: ["AAPL"], type: ["annualTotalAssets"] },
      annualTotalAssets: values.map(value => ({ asOfDate: "2023-12-31", periodType: "12M",
        currencyCode: "USD", reportedValue: { raw: value } })),
    }] } }).replace('"raw":100', '"raw":' + (raw ?? "100"));
    const capture: Capture = {
      id, taskKey: id, scopeKey, variant: "assets", dataset: "series", method: "GET",
      host: "fixture", path: "/series", query: task.request.query!, body: null, bodyText,
      fetchedAt, status: 200, contentType: "application/json", byteLength: bodyText.length,
      digest: "", redactedPaths: [], leaves: [], dynamic: false, error: null,
    };
    const ref = publishObject(root, capture);
    capture.digest = ref.digest;
    db.prepare("INSERT OR IGNORE INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at) VALUES (?,'{}','test','success',?,?)")
      .run(run, fetchedAt, fetchedAt);
    db.prepare("INSERT OR IGNORE INTO yahoo_objects VALUES (?,?,?,?,?)").run(ref.digest, ref.bytes, ref.kind, root, fetchedAt);
    db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,fetched_at,http_status,
       content_type,byte_length,digest,body_text,redacted_paths_json)
      VALUES (?,?,?,'series',?,'assets','GET','fixture','/series',?,?,200,'application/json',?,?,'','[]')`)
      .run(run, id, id, scopeKey, JSON.stringify(capture.query), fetchedAt, ref.bytes, ref.digest);
    db.prepare("INSERT INTO yahoo_capture_refs VALUES (?,?,?,0,?,?)").run(run, id, ref.digest, seq, fetchedAt);
    recordSeries(db, run, task, capture, readSeriesPage(task, capture), { fullHistory: false });
    return ref.digest;
  }
  return { add, db, root };
}

test("freezing A excludes B despite shared capture ID, entity and commit index", t => {
  const { add, db } = fixture(t);
  const digest = add("A", 4, [100]);
  const before = freezeInput(db, ["A"]);
  add("B", 10, [110]);
  const frozen = freezeInput(db, ["A"]);
  assert.deepEqual(frozen.versions.map(v => v.valueText), ["100"]);
  assert.equal(frozen.id, before.id);
  assert.deepEqual(frozen.versions.map(v => [v.runId, v.captureId, v.digest, v.seq]), [["A", "c1", digest, 1]]);
  db.exec("UPDATE yahoo_capture_refs SET commit_index=2 WHERE run_id='A'");
  assert.deepEqual(freezeInput(db, ["A"]).versions, []);
});

test("an unmarked change and repeated same-source observations never confirm a revision", t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  add("B", 5, [110]);
  add("C", 6, [110]);
  const rows = readVersions(db, key);
  assert.equal(selectVersion(rows, Infinity, true)?.value, "100");
  assert.equal(selectVersion(rows, Infinity, false)?.value, "110");
  assert.ok(rows.every(row => row.revision === null));
  assert.ok(rows.slice(1).every(row => row.flags.includes("unconfirmed") && row.availableAt === null));
  assert.equal(selectVersion([{ ...rows[1], availableAt: 100, flags: ["unconfirmed"] }], Infinity, true), null);
  assert.equal(freezeInput(db, ["C"]).versions[0].availableAt, null);
});

test("identical simultaneous bodies retain their own capture references", t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  add("B", 4, [100]);
  assert.deepEqual(freezeInput(db, ["A", "B"]).versions.map(v => v.runId).sort(), ["A", "B"]);
});

test("capture metadata participates in the frozen identity", t => {
  const { add, db } = fixture(t);
  add("A", 10, [100]);
  const frozen = freezeInput(db, ["A"]);
  db.exec("UPDATE yahoo_captures SET fetched_at='2024-01-04T00:00:00.000Z'");
  assert.notEqual(freezeInput(db, ["A"]).id, frozen.id);
});

test("original JSON number survives a lossy JavaScript number conversion", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100], 1, "9007199254740993");
  assert.equal(freezeInput(db, ["A"]).versions[0].valueText, "9007199254740993");
  await project(db, "A", scopeKey);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "9007199254740993");
});

for (const split of [false, true]) {
  test(`same-run conflict leaves the previous statement intact (split=${split})`, async t => {
    const { add, db } = fixture(t);
    add("A", 4, [110]);
    assert.equal((await project(db, "A", scopeKey)).status, "complete");
    add("B", 5, split ? [121] : [121, 122]);
    if (split) add("B", 6, [122], 2);
    for (let i = 0; i < 2; i++) {
      const result = await project(db, "B", scopeKey);
      assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "110");
      assert.notEqual(result.status, "complete");
      assert.match(result.reasons.join(" "), /conflict/i);
      const versions = freezeInput(db, ["B"]).versions;
      assert.equal(versions.length, 2);
      assert.ok(versions.every(v => v.flags.includes("conflict")));
    }
  });
}

test("unconfirmed change leaves the standard projection on the trusted baseline", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  await project(db, "A", scopeKey);
  add("B", 5, [110]);
  const result = await project(db, "B", scopeKey);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "100");
  assert.match(result.reasons.join(" "), /unconfirmed/i);
});

test("projecting just one capture honors conflicts already known by ingestion", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [121]);
  add("A", 5, [122], 2);
  const result = await project(db, "A", "c1");
  assert.match(result.reasons.join(" "), /conflict/i);
  assert.equal(db.prepare("SELECT count(*) AS n FROM financial_statements").get()?.n, 0);
});

test("an archive-only baseline still constrains the first standard projection", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  add("B", 5, [110]);
  const result = await project(db, "B", scopeKey);
  assert.match(result.reasons.join(" "), /unconfirmed/i);
  assert.equal(db.prepare("SELECT count(*) AS n FROM financial_statements").get()?.n, 0);
});

test("strict Parquet reads preserve the original value and provenance across freezes", async t => {
  const { add, db, root } = fixture(t);
  const previous = { ...process.env };
  t.after(() => {
    for (const name of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_WAREHOUSE_ROOT"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = join(root, "test.db");
  process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT = join(root, "warehouse");
  if (process.env.REQUIRE_WAREHOUSE_TESTS !== "1" && !(await checkWarehouse())) {
    return t.skip("optional warehouse runtime unavailable");
  }
  const digest = add("A", 4, [100]);
  add("B", 5, [110]);
  add("C", 6, [110]);
  const first = freezeInput(db, ["A"]);
  const combined = freezeInput(db, ["A", "B", "C"]);
  for (const frozen of [first, combined]) {
    const built = await buildWarehouse(frozen.id);
    assert.equal(built.status, "complete", built.reasons.join(" "));
    const result = await queryWarehouse(built.id, { query: "financials", asOfMs: Date.UTC(2024, 0, 9) });
    assert.deepEqual((result.rows as any[]).map(r => [r.value, r.runId, r.captureId, r.digest, r.revision]),
      [["100", "A", "c1", digest, null]]);
  }
});

test("unbound pre-migration digest revisions cannot establish a trusted baseline", t => {
  const { add, db } = fixture(t);
  db.prepare(`INSERT INTO yahoo_versions
    (id,entity_key,observed_at,available_at,revision,value_text,flags_json)
    VALUES ('old',?,1000,1000,?,'110','[]')`).run(key, "0".repeat(64));
  add("A", 4, [110]);
  assert.equal(selectVersion(readVersions(db, key), Infinity, true), null);
  const frozen = freezeInput(db, ["A"]);
  assert.equal(frozen.versions.length, 1);
  assert.ok(frozen.versions[0].flags.includes("unconfirmed"));
});

function mappingFixture(t: TestContext) {
  const { db, root, add } = fixture(t);
  add("A", 4, [100]);
  let seq = 1;
  function archive(dataset: string, body: unknown, query = {}, variant = dataset) {
    const ref = publishObject(root, { dataset, status: 200, bodyText: JSON.stringify(body) });
    db.prepare("INSERT INTO yahoo_objects VALUES (?,?,?,?,CURRENT_TIMESTAMP)")
      .run(ref.digest, ref.bytes, ref.kind, root);
    db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,fetched_at,http_status,
       content_type,byte_length,digest,body_text,redacted_paths_json)
      VALUES ('A',?,?,?,?,?,'GET','fixture','/fixture',?,'2024-01-04T00:00:00Z',200,
              'application/json',?,?,'','[]')`)
      .run(variant, variant, dataset, scopeKey, variant, JSON.stringify(query), ref.bytes, ref.digest);
    db.prepare("INSERT INTO yahoo_capture_refs VALUES ('A',?,?,0,?,CURRENT_TIMESTAMP)")
      .run(variant, ref.digest, ++seq);
  }
  const symbol = "AAPL";
  archive("quote", { quoteResponse: { result: [{ symbol, regularMarketPrice: 25, longName: "Apple" }] } });
  archive("summary", { quoteSummary: { result: [{ price: { symbol, currency: "USD" },
    assetProfile: { sector: "Tech" } }] } }, { modules: "price,assetProfile" });
  for (const interval of ["1d", "5m"]) {
    archive("chart", { chart: { result: [{ meta: { symbol, dataGranularity: interval, currency: "USD" },
      timestamp: [1704153600], indicators: { quote: [{ close: [25] }] } }] } },
      { interval, period1: "0", period2: "1704240000" }, interval);
  }
  archive("options", { optionChain: { result: [{ underlyingSymbol: symbol, expirationDates: [1704153600],
    options: [{ expirationDate: 1704153600, calls: [
      { contractSymbol: "AAPL240102C00010000", expiration: 1704153600, strike: 10 },
    ], puts: [] }] }] } }, {}, "root");
  archive("search", { news: [{ uuid: "apple", title: "Apple news" }] });
  return db;
}

for (const expected of [undefined, 11]) {
  test(`Yahoo mapping routes every projection to LOCAL even when local AAPL tracks MSFT (pin=${expected})`, async t => {
    const db = mappingFixture(t);
    db.exec(`INSERT INTO instruments(id,symbol,yahoo_symbol,name) VALUES
      (11,'LOCAL','aapl','Local'),(22,'AAPL','MSFT','Other')`);
    const result = await project(db, "A", scopeKey, expected);
    assert.equal(result.status, "complete", result.reasons.join(" "));
    assert.deepEqual(db.prepare("SELECT * FROM instruments ORDER BY id").all()
      .map(r => [r.symbol, r.yahoo_symbol, r.name, r.sector, r.currency]), [
        ["LOCAL", "aapl", "Apple", "Tech", "USD"], ["AAPL", "MSFT", "Other", null, null],
      ]);
    for (const table of ["sync_state", "daily_bars", "intraday_bars", "options", "instrument_news", "financial_statements"]) {
      assert.deepEqual(db.prepare(`SELECT instrument_id FROM ${table}`).all().map(r => r.instrument_id), [11], table);
    }
  });
}

for (const [scenario, records, expected, reason] of [
  ["two explicit mappings", "(11,'LOCAL','AAPL'),(22,'OTHER','aapl')", undefined, /ambiguous/i],
  ["fallback and explicit mapping, even with a pin", "(11,'LOCAL','AAPL'),(22,'AAPL','')", 11, /ambiguous/i],
  ["local symbol already mapped away", "(22,'AAPL','MSFT')", undefined, /mapping/i],
  ["wrong pin", "(11,'LOCAL','AAPL'),(22,'AAPL','MSFT')", 22, /mismatch/i],
  ["unknown pin", "(22,'OTHER','MSFT')", 11, /mismatch/i],
] as const) {
  test(`Yahoo mapping rejects ${scenario} before any projection writes`, async t => {
    const db = mappingFixture(t);
    db.exec("INSERT INTO instruments(id,symbol,yahoo_symbol) VALUES " + records);
    const changes = () => db.prepare("SELECT total_changes() AS n").get()?.n;
    const before = changes();
    const result = await project(db, "A", scopeKey, expected);
    assert.equal(result.status, "failed");
    assert.match(result.reasons.join(" "), reason);
    assert.equal(changes(), before);
  });
}

test("Yahoo mapping preserves a null fallback on profile refresh", async t => {
  const db = mappingFixture(t);
  db.exec("INSERT INTO instruments(id,symbol) VALUES (11,'AAPL')");
  assert.equal((await project(db, "A", "quote", 11)).status, "complete");
  assert.deepEqual(db.prepare("SELECT name,yahoo_symbol FROM instruments").all()
    .map(r => [r.name, r.yahoo_symbol]), [["Apple", null]]);
});
