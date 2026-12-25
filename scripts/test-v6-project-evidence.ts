import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { makeTask, type Capture } from "../src/providers/yahoo-contracts.js";
import { buildWarehouse, checkWarehouse, queryWarehouse } from "../src/quant/warehouse.js";
import { readSeriesPage, recordSeries } from "../src/services/yahoo-backfill.js";
import { project, freezeInput } from "../src/services/yahoo-project.js";
import { readVersions, recordVersion, selectVersion } from "../src/services/yahoo-quality.js";
import { getFinancials } from "../src/services/query.service.js";
import { closeStorageBackend } from "../src/storage/sqlite.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { publishObject } from "../src/storage/yahoo-objects.js";

const key = "AAPL|/series|annualTotalAssets|2023-12-31|12M|USD|reported";
const scopeKey = "symbol:AAPL";
const task = makeTask({
  dataset: "series", scopeKey, variant: "assets",
  request: { method: "GET", host: "fixture", path: "/series",
    query: { type: "annualTotalAssets", period1: "0", period2: "1704067200" } },
});

function fixture(t: TestContext, legacy = false) {
  const root = mkdtempSync(join(tmpdir(), "v6-evidence-"));
  const conn = openDatabase(join(root, "test.db"));
  t.after(() => {
    conn.close();
    rmSync(root, { recursive: true, force: true });
  });
  applySqliteMigrations(conn, loadSqliteMigrations().filter(m => !legacy || m.version < "0032"));
  const db = conn.db;
  function add(run: string, day: number, values: number[], seq = 1, raw?: string, currency = "USD", unit?: string, path = "/series") {
    const fetchedAt = new Date(Date.UTC(2024, 0, day)).toISOString();
    const id = "c" + seq;
    const bodyText = JSON.stringify({ timeseries: { result: [{
      meta: { symbol: ["AAPL"], type: ["annualTotalAssets"] },
      annualTotalAssets: values.map(value => ({ asOfDate: "2023-12-31", periodType: "12M",
        currencyCode: currency, unit, reportedValue: { raw: value } })),
    }] } }).replace('"raw":100', '"raw":' + (raw ?? "100"));
    const capture: Capture = {
      id, taskKey: id, scopeKey, variant: "assets", dataset: "series", method: "GET",
      host: "fixture", path, query: task.request.query!, body: null, bodyText,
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
      VALUES (?,?,?,'series',?,'assets','GET','fixture',?,?,?,200,'application/json',?,?,'','[]')`)
      .run(run, id, id, scopeKey, path, JSON.stringify(capture.query), fetchedAt, ref.bytes, ref.digest);
    db.prepare("INSERT INTO yahoo_capture_refs VALUES (?,?,?,0,?,?)").run(run, id, ref.digest, seq, fetchedAt);
    const page = readSeriesPage(task, capture);
    if (legacy) {
      // Pre-0032 persisted source and projection independently, without links.
      const entity = key.replace("/series", path).replace("USD", currency);
      const time = Date.parse(fetchedAt);
      db.prepare(`INSERT INTO yahoo_observations VALUES
        (?,?,'AAPL','annualTotalAssets','2023-12-31',NULL,'12M',?,'reported',?,'assets',0,?)`)
        .run(run, id, currency, values[0], fetchedAt);
      db.prepare(`INSERT INTO yahoo_versions
        (id,entity_key,observed_at,available_at,value_text,run_id,capture_id,object_digest,commit_index)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(run, entity, time, time, String(values[0]), run, id, ref.digest, seq);
    } else recordSeries(db, run, task, capture, page, { fullHistory: false });
    return ref.digest;
  }
  return { add, db, root, upgrade() { applySqliteMigrations(conn); legacy = false; } };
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

for (const replay of ["A", "B"]) {
  test(`late same-time conflict retracts a published statement on replay of ${replay}`, async t => {
    const { add, db } = fixture(t);
    add("A", 4, [100]);
    assert.equal((await project(db, "A", scopeKey)).status, "complete");
    add("B", 4, [110]);
    assert.equal(selectVersion(readVersions(db, key), Infinity, true), null);
    for (const run of [replay, "A", "B"]) {
      const result = await project(db, run, scopeKey);
      assert.equal(result.status, "limited");
      assert.match(result.reasons.join(" "), /conflict/);
      assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
    }
  });
}

test("late conflict restores a prior trusted projection and leaves independent provider data intact", async t => {
  const { add, db } = fixture(t);
  add("prior", 3, [100]);
  await project(db, "prior", scopeKey);
  add("A", 4, [120]);
  db.prepare(`UPDATE yahoo_versions SET revision='source-2',available_at=observed_at,flags_json='[]'
    WHERE run_id='A' AND entity_key=?`).run(key);
  await project(db, "A", scopeKey);
  const value = () => db.prepare("SELECT value FROM financial_statements").get()?.value;
  assert.equal(value(), "120");
  db.exec("UPDATE financial_statements SET unverified_yahoo_revenue='legacy evidence'");
  add("B", 4, [110]);
  assert.equal((await project(db, "A", scopeKey)).status, "limited");
  assert.equal(value(), "100");
  assert.equal(db.prepare("SELECT unverified_yahoo_revenue FROM financial_statements").get()?.unverified_yahoo_revenue,
    "legacy evidence");
  db.exec("UPDATE financial_statements SET value='77',source='investing'");
  assert.equal((await project(db, "B", scopeKey)).status, "limited");
  assert.equal(value(), "77");
});

test("the newest trusted currency wins for a shared standard statement key", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  add("B", 5, [110]);
  add("D", 6, [120], 1, undefined, "EUR");
  assert.equal((await project(db, "B", scopeKey)).status, "limited");
  for (const run of ["D", "A", "D", "A"]) {
    assert.equal((await project(db, run, scopeKey)).status, "complete");
    const row = db.prepare("SELECT value,currency FROM financial_statements").get();
    assert.deepEqual([row.value, row.currency], ["120", "EUR"]);
  }
});

test("unconfirmed change leaves the standard projection on the trusted baseline", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  await project(db, "A", scopeKey);
  add("B", 5, [110]);
  const result = await project(db, "B", scopeKey);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "100");
  assert.match(result.reasons.join(" "), /unconfirmed/i);
});

for (const order of [["A", "B"], ["B", "A"]]) {
  test(`trusted statement survives repeated replay in order ${order.join(",")}`, async t => {
    const { add, db } = fixture(t);
    add("A", 4, [100]);
    add("B", 5, [110]);
    const value = () => db.prepare("SELECT value FROM financial_statements").get()?.value;
    let seenBaseline = false;
    for (const run of [...order, ...order]) {
      seenBaseline ||= run === "A";
      assert.equal((await project(db, run, scopeKey)).status, run === "A" ? "complete" : "limited");
      assert.equal(value(), seenBaseline ? "100" : undefined);
    }
    add("C", 6, [120]);
    db.prepare(`UPDATE yahoo_versions SET revision='source-2',available_at=observed_at,flags_json='[]'
      WHERE run_id='C' AND entity_key=?`).run(key);
    assert.equal((await project(db, "C", scopeKey)).status, "complete");
    for (const run of order) {
      await project(db, run, scopeKey);
      assert.equal(value(), "120");
    }
  });
}

test("a rejected projection cannot block a later repeat of an archive-only trusted baseline", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  add("B", 5, [110]);
  add("C", 6, [100], 1, "1e2");
  assert.equal((await project(db, "B", scopeKey)).status, "limited");
  assert.equal((await project(db, "C", scopeKey)).status, "complete");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "1e2");
  await project(db, "A", scopeKey);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "1e2");
});

test("equal decimals keep exact tokens and source references in both ledgers", async t => {
  const { add, db } = fixture(t);
  const tokens = ["100", "100.0", "1e2"];
  const digests = tokens.map((v, i) => add("A", 4 + i, [100], i + 1, v));
  const versions = freezeInput(db, ["A"]).versions.sort((a, b) => a.seq - b.seq);
  assert.deepEqual(versions.map(v => [v.valueText, v.captureId, v.digest, v.flags]),
    tokens.map((v, i) => [v, "c" + (i + 1), digests[i], []]));
  assert.equal((await project(db, "A", scopeKey)).status, "complete");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "1e2");
  add("B", 7, [100], 1, "100.00");
  assert.equal((await project(db, "B", scopeKey)).status, "complete");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "100.00");
});

test("an equivalent spelling cannot substitute for the captured token in evidence", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100], 1, "1e2");
  db.prepare("UPDATE yahoo_versions SET value_text='100' WHERE entity_key=?").run(key);
  assert.equal((await project(db, "A", scopeKey)).status, "limited");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
});

test("adjacent unsafe integers remain conflicting through projection", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100], 1, "9007199254740992");
  add("A", 5, [100], 2, "9007199254740993");
  assert.equal((await project(db, "A", scopeKey)).status, "limited");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
  assert.deepEqual(readVersions(db, key).map(v => [v.value, v.flags.includes("conflict")]),
    [["9007199254740992", true], ["9007199254740993", true]]);
});

test("version comparisons use exact JSON decimals only", t => {
  const { db } = fixture(t);
  for (const [a, b, equal] of [
    ["-0.000", "0e200", true], ["-0.01000", "-1E-2", true],
    ["9007199254740993", "90071992547409930e-1", true],
    ["0.10000000000000000000001", "0.1", false],
    ["", "0", false], ["0x64", "100", false], ["1_00", "100", false],
    [" 100", "100", false], ["foo", "bar", false],
  ] as const) {
    const input = { entityKey: "pair|" + a, observedAt: 42, availableAt: 42 };
    recordVersion(db, { ...input, value: a });
    recordVersion(db, { ...input, value: b });
    const versions = readVersions(db, input.entityKey);
    assert.equal(versions.length, 2);
    assert.ok(versions.every(v => v.flags.includes("conflict") === !equal), a);
  }
});

test("projecting just one capture honors conflicts already known by ingestion", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [121]);
  add("A", 5, [122], 2);
  const result = await project(db, "A", "c1");
  assert.match(result.reasons.join(" "), /conflict/i);
  assert.equal(db.prepare("SELECT count(*) AS n FROM financial_statements").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM instruments").get()?.n, 0);
});

test("an archive-only baseline still constrains the first standard projection", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  add("B", 5, [110]);
  const result = await project(db, "B", scopeKey);
  assert.match(result.reasons.join(" "), /unconfirmed/i);
  assert.equal(db.prepare("SELECT count(*) AS n FROM financial_statements").get()?.n, 0);
});

async function warehouseFixture(t: TestContext) {
  const context = fixture(t);
  const { root } = context;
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
    t.skip("optional warehouse runtime unavailable");
    return;
  }
  return context;
}

test("strict Parquet reads retain each equivalent spelling with its own capture", async t => {
  const context = await warehouseFixture(t);
  if (!context) return;
  const { add, db } = context;
  const tokens = ["100", "100.0", "1e2"];
  const digests = tokens.map((v, i) => add("A", 4 + i, [100], i + 1, v));
  const built = await buildWarehouse(freezeInput(db, ["A"]).id);
  assert.equal(built.status, "complete", built.reasons.join(" "));
  for (const [i, token] of tokens.entries()) {
    const result = await queryWarehouse(built.id, { query: "financials", asOfMs: Date.UTC(2024, 0, 4 + i) });
    assert.deepEqual((result.rows as any[]).map(r => [r.value, r.captureId, r.digest, r.seq]),
      [[token, "c" + (i + 1), digests[i], i + 1]]);
  }
});

test("strict Parquet reads preserve the original value and provenance across freezes", async t => {
  const context = await warehouseFixture(t);
  if (!context) return;
  const { add, db } = context;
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

function queryFixture(t: TestContext, legacy = false) {
  const { add, db, root, upgrade } = fixture(t, legacy);
  const old = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = join(root, "test.db");
  t.after(() => {
    closeStorageBackend();
    if (old === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = old;
  });
  return { add, db, upgrade };
}

test("archive-only conflict immediately withdraws a published value and reports the field", async t => {
  const { add, db } = queryFixture(t);
  add("A", 4, [100]);
  await project(db, "A", scopeKey);
  add("B", 4, [110]);
  const result = await getFinancials("AAPL");
  assert.deepEqual(result?.periods, []);
  assert.match(JSON.stringify(result?.quality), /conflict/);
  add("D", 6, [150], 1, undefined, "EUR");
  await project(db, "D", scopeKey);
  add("E", 6, [151], 1, undefined, "EUR");
  await project(db, "E", scopeKey);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
});

test("replaying a projection cannot restore revoked availability", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  await project(db, "A", scopeKey);
  db.exec("UPDATE yahoo_versions SET available_at=NULL WHERE is_projection=0");
  assert.equal((await project(db, "A", scopeKey)).status, "limited");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
});

test("currency contradictions stay quarantined across single-capture replays", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  add("A", 4, [120], 2, undefined, "EUR");
  for (const target of ["c1", scopeKey]) {
    assert.equal((await project(db, "A", target)).status, "limited");
    assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
  }
});

test("different source paths cannot hide a same-run disagreement from the frozen ledger", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  add("A", 5, [120], 2, undefined, "USD", undefined, "/other/series");
  assert.ok(freezeInput(db, ["A"]).versions.every(v => v.flags.includes("conflict")));
  assert.equal((await project(db, "A", "c1")).status, "limited");
});

test("unit-scaled amounts agree without losing their raw units or tokens", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100], 1, undefined, "USD", "millions");
  add("A", 5, [100000000], 2, undefined, "USD", "ones");
  assert.equal((await project(db, "A", scopeKey)).status, "complete");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "100000000");
  assert.equal(readVersions(db, key + "|millions")[0].value, "100");
});

test("a delayed older numeric source version does not override the higher revision", t => {
  const { db } = fixture(t);
  for (const [time, revision] of [[100,"10"],[200,"2"]] as const) {
    recordVersion(db, { entityKey: key, observedAt: time, availableAt: time, revision, value: revision });
  }
  assert.equal(selectVersion(readVersions(db, key), 300, true)?.revision, "10");
});

test("a missing ledger cannot turn an ingested statement into an untracked legacy observation", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  db.exec("DELETE FROM yahoo_versions");
  assert.equal((await project(db, "A", scopeKey)).status, "limited");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
});

test("archive-only conflict restores the previous verified value before any replay", async t => {
  const { add, db } = fixture(t);
  add("prior", 3, [100]);
  await project(db, "prior", scopeKey);
  add("A", 4, [120]);
  db.prepare(`UPDATE yahoo_versions SET revision='source-2',available_at=observed_at,flags_json='[]'
    WHERE run_id='A' AND entity_key=?`).run(key);
  await project(db, "A", scopeKey);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "120");
  add("B", 4, [110]);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "100");
});

test("a replay rechecks financial evidence without rewriting an unchanged statement", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  await project(db, "A", scopeKey, undefined, true);
  db.exec("CREATE TRIGGER no_duplicate BEFORE INSERT ON financial_statements BEGIN SELECT RAISE(ABORT,'duplicate'); END");
  assert.equal((await project(db, "A", scopeKey, undefined, true)).status, "complete");
  add("B", 4, [110]);
  assert.equal((await project(db, "A", scopeKey, undefined, true)).status, "limited");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
});

test("direct reads suppress revoked evidence before replay and return exact source references", async t => {
  const { add, db } = queryFixture(t);
  const digest = add("A", 4, [100]);
  await project(db, "A", scopeKey);
  const initial = await getFinancials("AAPL");
  db.exec("UPDATE yahoo_versions SET available_at=NULL WHERE is_projection=0");
  assert.deepEqual((await getFinancials("AAPL"))?.periods, []);
  assert.deepEqual(initial?.periods[0].fieldEvidence["Total Assets"],
    { runId: "A", captureId: "c1", digest, seq: 1, observedAt: Date.UTC(2024, 0, 4) });
});

test("replay binds pre-link projections to exact evidence for later archive-only withdrawals", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100]);
  await project(db, "A", scopeKey);
  db.exec("UPDATE yahoo_versions SET evidence_id=NULL; UPDATE financial_statements SET yahoo_version_id=NULL");
  assert.equal((await project(db, "A", scopeKey)).status, "complete");
  add("B", 4, [110]);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
});

for (const timing of ["before", "after", "already flagged"]) {
  test(`0032 withdraws an archived conflict without replay (${timing})`, async t => {
    const { add, db, upgrade } = queryFixture(t, true);
    add("A", 4, [100]);
    db.exec(`INSERT INTO instruments(id,symbol,yahoo_symbol) VALUES (1,'LOCAL','aapl');
      INSERT INTO financial_statements(instrument_id,statement_type,period_type,period_end,field_name,
        value,currency,source,value_basis) VALUES
        (1,'BALANCE','ANNUAL','2023-12-31','Total Assets','100','USD','yahoo','reported'),
        (1,'BALANCE','ANNUAL','2023-12-31','Other','100','USD','yahoo','reported');
      INSERT INTO yahoo_versions(id,entity_key,observed_at,available_at,value_text,
        run_id,capture_id,object_digest,commit_index,is_projection)
      SELECT 'projection','AAPL|BALANCE|ANNUAL|2023-12-31|Total Assets|reported|USD',
        observed_at,available_at,value_text,run_id,capture_id,object_digest,commit_index,1
        FROM yahoo_versions WHERE id='A'`);
    const conflict = () => add("B", 4, [110], 1, undefined, "USD", undefined, "/other/series");
    if (timing === "before") conflict();
    if (timing === "already flagged") {
      add("B", 4, [110]);
      // The old writer flagged both sources but never revisited A's projection.
      db.exec(`UPDATE yahoo_versions SET flags_json='["conflict"]' WHERE is_projection=0`);
    }
    upgrade();
    if (timing === "after") {
      assert.equal((await getFinancials("LOCAL"))?.periods[0].fields["Total Assets"], "100");
      conflict();
    }
    const result = await getFinancials("LOCAL");
    assert.deepEqual(result?.periods[0].fields, { Other: "100" });
    assert.match(JSON.stringify(result?.quality), /conflict/);
    assert.equal(db.prepare("SELECT count(*) n FROM financial_statements").get()?.n, 1);
    assert.ok(freezeInput(db, ["A", "B"]).versions.every(v => v.flags.includes("conflict")));
    assert.equal((await project(db, "A", scopeKey)).status, "limited");
  });
}

test("an archive-only disagreement across scales withdraws the normalized statement", async t => {
  const { add, db } = fixture(t);
  add("A", 4, [100], 1, undefined, "USD", "millions");
  await project(db, "A", scopeKey);
  add("B", 4, [100000001], 1, undefined, "USD", "ones");
  assert.equal(db.prepare("SELECT value FROM financial_statements").get(), undefined);
  assert.ok(freezeInput(db, ["A", "B"]).versions.every(v => v.flags.includes("conflict")));
});
