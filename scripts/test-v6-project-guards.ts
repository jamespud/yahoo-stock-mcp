import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { config } from "../src/config.js";
import { canonicalQuery, type Capture } from "../src/providers/yahoo-contracts.js";
import { project } from "../src/services/yahoo-project.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { freezeMembers } from "../src/storage/yahoo-members.js";
import { stageObject } from "../src/storage/yahoo-objects.js";

const start = Date.parse("2024-01-02T00:00:00Z") / 1000;
const day = 86400;
const window = { period1: start, period2: start + 2 * day };
const scope = "symbol:AAPL";
const fetchedAt = "2026-12-23T00:00:00Z";

function archive(t: TestContext) {
  const root = mkdtempSync(resolve(tmpdir(), "yahoo-project-"));
  const conn = openDatabase(resolve(root, "test.db"));
  t.after(() => {
    conn.close();
    rmSync(root, { recursive: true, force: true });
  });
  applySqliteMigrations(conn, loadSqliteMigrations());
  const db = conn.db;
  db.prepare("INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at) VALUES ('run','{}','test','success',?,?)")
    .run(fetchedAt, fetchedAt);
  let seq = 0;
  async function add(dataset: string, data: unknown, query: Record<string, string | number> = {}, overrides: Partial<Capture> = {}) {
    const id = "c" + ++seq;
    const bodyText = JSON.stringify(data);
    const cap: Capture = {
      id, taskKey: "task-" + id, dataset, scopeKey: scope, variant: query.interval ? query.interval + ":regular:w1" : dataset,
      method: "GET", host: "query1.finance.yahoo.com", path: "/fixture", query: canonicalQuery(query), body: null,
      fetchedAt, status: 200, contentType: "application/json", byteLength: Buffer.byteLength(bodyText), digest: "",
      bodyText, redactedPaths: [], leaves: [], dynamic: false, error: null, ...overrides,
    };
    const ref = await stageObject(root, cap);
    db.prepare("INSERT OR IGNORE INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
      .run(ref.digest, ref.bytes, ref.kind, root, fetchedAt);
    db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,fetched_at,http_status,
       content_type,byte_length,digest,body_text,redacted_paths_json,error)
      VALUES ('run',?,?,?,?,?,?,?,?,?,?,?,?,?,?,'','[]',?)`)
      .run(id, cap.taskKey, dataset, cap.scopeKey, cap.variant, cap.method, cap.host, cap.path, JSON.stringify(cap.query),
        cap.fetchedAt, cap.status, cap.contentType, ref.bytes, ref.digest, cap.error);
    db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES ('run',?,?,0,?,?)")
      .run(id, ref.digest, seq, fetchedAt);
    return id;
  }
  return { db, add, replay: (key = scope) => project(db, "run", key) };
}

function chart(dataGranularity: string, timestamp: unknown[], close: unknown[], symbol = "AAPL") {
  return { chart: { result: [{ meta: { symbol, dataGranularity }, timestamp, indicators: { quote: [{ close }] } }] } };
}

test("only 1d feeds daily bars when aggregate periods share its timestamp", async (t) => {
  const { db, add, replay } = archive(t);
  await add("chart", chart("1d", [start], [11]), { ...window, interval: "1d" });
  for (const interval of ["5d", "1wk", "1mo", "3mo"]) {
    await add("chart", chart(interval, [start, start + day], [88, 99]), { ...window, interval });
  }
  await add("chart", chart("1h", [start], [22]), { ...window, interval: "60m" });
  for (let pass = 0; pass < 2; pass++) {
    assert.equal((await replay()).status, "complete");
    assert.deepEqual(db.prepare("SELECT trade_date,close FROM daily_bars").all().map(r => [r.trade_date, r.close]),
      [["2024-01-02", "11"]]);
    assert.deepEqual(db.prepare("SELECT bar_interval,close FROM intraday_bars").all().map(r => [r.bar_interval, r.close]),
      [["60m", "22"]]);
    assert.equal(db.prepare("SELECT last_bar_date FROM sync_state").get()?.last_bar_date, "2024-01-02");
  }
});

test("daily and intraday rows respect [period1, period2) without coercing bad timestamps", async (t) => {
  const { db, add, replay } = archive(t);
  for (const interval of ["1d", "5m"]) {
    const stamps = [null, start - day, start, String(start + day), start + day, window.period2, start + 9 * day];
    await add("chart", chart(interval, stamps, [5, 6, 10, 12, null, 13, 99]), { ...window, interval });
  }
  assert.equal((await replay()).status, "complete");
  assert.deepEqual(db.prepare("SELECT trade_date,close FROM daily_bars").all().map(r => [r.trade_date, r.close]),
    [["2024-01-02", "10"]]);
  assert.deepEqual(db.prepare("SELECT ts,close FROM intraday_bars").all().map(r => [r.ts, r.close]),
    [["2024-01-02 00:00:00", "10"]]);
  assert.equal(db.prepare("SELECT last_bar_date FROM sync_state").get()?.last_bar_date, "2024-01-02");
});

test("last_bar_date advances by trade date and survives older replays and a pre-existing quote", async (t) => {
  const { db, add, replay } = archive(t);
  await add("quote", { quoteResponse: { result: [{ symbol: "AAPL", price: 42 }] } });
  const older = await add("chart", chart("1d", [start], [11]), { ...window, interval: "1d" });
  await add("chart", chart("1d", [start + day, start], [12, 11]), { ...window, interval: "1d" });
  assert.equal((await replay()).status, "complete");
  const last = () => db.prepare("SELECT last_bar_date FROM sync_state").get()?.last_bar_date;
  assert.equal(last(), "2024-01-03");
  assert.equal((await replay(older)).status, "complete");
  assert.equal(last(), "2024-01-03");
});

test("invalid captures never create instruments or business rows and cannot report complete", async (t) => {
  const { db, add, replay } = archive(t);
  const query = { ...window, interval: "1d" };
  const good = chart("1d", [start], [11]);
  const rejected = await add("chart", good, query);
  db.prepare(`INSERT INTO yahoo_tasks(run_id,task_key,dataset,scope_key,variant,method,host,path,query_json,status,terminal)
    SELECT run_id,task_key,dataset,scope_key,variant,method,host,path,query_json,'failed','invalid-business-data'
    FROM yahoo_captures WHERE id=?`).run(rejected);
  const cases = {
    "rejected task": rejected,
    "transport error": await add("chart", good, query, { error: "truncated" }),
    "Yahoo error": await add("chart", { chart: { ...good.chart, error: { code: "Unauthorized" } } }, query),
    "missing identity": await add("chart", { chart: { result: [{ ...good.chart.result[0], meta: {} }] } }, query),
    "bad symbol": await add("chart", chart("1d", [start], [42], "MSFT"), query),
    "wrong interval": await add("chart", chart("1wk", [start], [42]), query),
    "unknown interval": await add("chart", chart("7d", [start], [42]), { ...query, interval: "7d" }),
    "outside only": await add("chart", chart("1d", [window.period2], [11]), query),
    "bad window": await add("chart", good, { ...query, period1: "bad" }),
    "no prices": await add("chart", chart("1d", [start], [null]), query),
    "empty quote": await add("quote", { quoteResponse: { result: [{ symbol: "AAPL" }] } }),
    "foreign quote": await add("quote", { quoteResponse: { result: [{ symbol: "MSFT", price: 1 }] } }),
    "foreign summary": await add("summary", { quoteSummary: { result: [{ price: { symbol: "MSFT", regularMarketPrice: 1 } }] } }, { modules: "price" }),
    "foreign profile": await add("summary", { quoteSummary: { result: [{ quoteType: { symbol: "MSFT" }, assetProfile: { sector: "Tech" } }] } }, { modules: "assetProfile" }),
    "empty summary": await add("summary", { quoteSummary: { result: [{ price: { symbol: "AAPL" } }] } }, { modules: "price" }),
    "bad chain": await add("options", { optionChain: { result: [{ underlyingSymbol: "AAPL", options: [
      { expirationDate: start, calls: [{ contractSymbol: "bogus", strike: 1 }], puts: [] },
    ] }] } }, {}, { variant: "root" }),
    "empty news": await add("search", { news: [{ title: " " }] }),
    "failed HTTP": await add("quote", { quoteResponse: { result: [{ symbol: "AAPL", price: 42 }] } }, {}, { status: 503 }),
  };
  const violations = [];
  for (const [reason, id] of Object.entries(cases)) {
    const before = db.prepare("SELECT total_changes() AS n").get()?.n;
    const result = await replay(id);
    if (db.prepare("SELECT total_changes() AS n").get()?.n !== before || result.status === "complete") violations.push(reason);
  }
  assert.deepEqual(violations, []);
});

test("a metadata-only standard field beside a valued archive field is not a corrupt statement", async t => {
  const { db, add, replay } = archive(t);
  const meta = { symbol: ["AAPL"], type: ["trailingTotalRevenue"] };
  const batch = (row: unknown) => add("statements", { timeseries: { result: [
    row,
    { meta: { symbol: ["AAPL"], type: ["trailingGrossProfit"] }, trailingGrossProfit: [
      { asOfDate: "2024-01-02", periodType: "TTM", currencyCode: "USD", reportedValue: { raw: 20 } },
    ] },
  ] } }, { ...window, type: "trailingTotalRevenue,trailingGrossProfit" });
  const id = await batch({ meta });
  assert.equal((await replay(id)).status, "limited");
  assert.equal(db.prepare("SELECT count(*) n FROM financial_statements").get()?.n, 0);
  await add("chart", chart("1d", [start], [11]), { ...window, interval: "1d" });
  assert.equal((await replay()).status, "complete");
  assert.equal((await replay(await batch({ meta, trailingTotalRevenue: "bad" }))).status, "failed");
  assert.equal((await replay(await batch({ meta: { ...meta, symbol: ["MSFT"] } }))).status, "failed");
});

test("financial projection excludes foreign identities and both sides of the requested window", async (t) => {
  const { db, add, replay } = archive(t);
  const row = (symbol: string, dates: string[]) => ({
    meta: { symbol: [symbol], type: ["EQT07_12M"] },
    EQT07_12M: dates.map(asOfDate => ({ asOfDate, periodType: "12M", currencyCode: "USD", restatedValue: { raw: 123 } })),
  });
  await add("series", { timeseries: { result: [row("AAPL", ["2024-01-01", "2024-01-02", "2024-01-04"])] } },
    { ...window, type: "EQT07_12M" });
  const foreign = await add("statements", { timeseries: { result: [row("MSFT", ["2024-01-03"])] } },
    { ...window, type: "EQT07_12M" });
  await replay();
  assert.deepEqual(db.prepare("SELECT period_end FROM financial_statements ORDER BY period_end").all().map(r => r.period_end),
    ["2024-01-02"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM yahoo_versions").get()?.n, 1);
  assert.notEqual((await replay(foreign)).status, "complete");
});

test("universe projects frozen equity children even with a directory capture, without crossing scopes", async (t) => {
  const { db, add, replay } = archive(t);
  await add("screener", { finance: { result: [] } }, {}, { scopeKey: "universe:US" });
  db.prepare("UPDATE yahoo_runs SET manifest_json=?").run(JSON.stringify({ universe: ["US"] }));
  const freeze = (scopeKey: string, symbol: string, market: string, exchange: string) =>
    freezeMembers(db, "run", { scopeKey, round: 1, rawUnique: 1, matched: 1, total: 1, memberComplete: true, rankComplete: false, gaps: [] },
      [{ id: symbol, symbol, market, asset: "EQUITY", exchange, firstSeen: start * 1000, validUntil: null }]);
  freeze("universe:US", "AAPL", "US", "NMS");
  freeze("universe:HK", "0700.HK", "HK", "HKG");
  freeze("market:US", "MSFT", "US", "NMS");
  for (const symbol of ["AAPL", "0700.HK", "SPY", "MSFT"]) {
    await add("chart", chart("1d", [start], [42], symbol), { ...window, interval: "1d" }, { scopeKey: "symbol:" + symbol });
  }
  assert.equal((await replay("universe:US")).status, "complete");
  assert.deepEqual(db.prepare("SELECT symbol FROM instruments JOIN daily_bars ON instrument_id=id").all().map(r => r.symbol), ["AAPL"]);
  assert.equal((await replay("run")).status, "complete");
  assert.equal((await replay("symbol:ABSENT")).status, "failed");
  assert.equal(db.prepare("SELECT count(*) AS n FROM instruments").get()?.n, 1);
});

test("an incomplete option chain rolls back all legs and leaves no new instrument", async (t) => {
  const { db, add, replay } = archive(t);
  const options = [{ expirationDate: start, calls: [
    { contractSymbol: "AAPL240102C00100000", expiration: start, strike: 100 },
    { contractSymbol: "AAPL240102C00101000", expiration: start },
  ], puts: [] }];
  const body = { optionChain: { result: [{ underlyingSymbol: "AAPL", expirationDates: [start], options }] } };
  const invalid = await add("options", body, {}, { variant: "root" });
  assert.equal((await replay(invalid)).status, "failed");
  assert.equal(db.prepare("SELECT count(*) AS n FROM options").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM instruments").get()?.n, 0);
  options[0].calls[1].strike = 101;
  const valid = await add("options", body, {}, { variant: "root" });
  assert.equal((await replay(valid)).status, "complete");
  assert.equal(db.prepare("SELECT count(*) AS n FROM options").get()?.n, 2);
});

test("a projection write failure rolls back that capture and the same archive can be replayed", async (t) => {
  const { db, add, replay } = archive(t);
  await add("chart", chart("1d", [start, start + day], [11, 12]), { ...window, interval: "1d" });
  db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON daily_bars WHEN NEW.trade_date='2024-01-03'
    BEGIN SELECT RAISE(ABORT, 'test write failure'); END`);
  assert.equal((await replay()).status, "failed");
  assert.equal(db.prepare("SELECT count(*) AS n FROM daily_bars").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM instruments").get()?.n, 0);
  db.exec("DROP TRIGGER reject_second");
  assert.equal((await replay()).status, "complete");
  assert.equal(db.prepare("SELECT count(*) AS n FROM daily_bars").get()?.n, 2);
});

test("financial replay respects provider priority and rejects malformed statement observations", async (t) => {
  const { db, add, replay } = archive(t);
  const prior = config.primaryProvider;
  t.after(() => { config.primaryProvider = prior; });
  const item = { asOfDate: "2024-01-02", currencyCode: "USD", periodType: "12M", reportedValue: { raw: 123 } };
  await add("statements", { timeseries: { result: [{
    meta: { symbol: ["AAPL"], type: ["annualTotalRevenue", "annualNetIncome"] },
    annualTotalRevenue: [item],
    annualNetIncome: [
      { ...item, periodType: "3M" },
      { ...item, currencyCode: undefined, asOfDate: "2024-01-03" },
      { ...item, reportedValue: { raw: "not a number" } },
    ],
  }] } }, { ...window, type: "annualTotalRevenue,annualNetIncome" });
  db.exec(`INSERT INTO instruments(symbol,name) VALUES ('AAPL','Apple');
    INSERT INTO financial_statements(instrument_id,statement_type,period_type,period_end,field_name,value,currency,source)
    SELECT id,'INCOME','ANNUAL','2024-01-02','Total Revenue','456','USD','investing' FROM instruments WHERE symbol='AAPL'`);
  const rows = () => db.prepare("SELECT field_name,source,value FROM financial_statements").all()
    .map(r => [r.field_name, r.source, r.value]);
  config.primaryProvider = "investing";
  assert.equal((await replay()).status, "complete");
  assert.deepEqual(rows(), [["Total Revenue", "investing", "456"]]);
  config.primaryProvider = "yahoo";
  assert.equal((await replay()).status, "complete");
  assert.deepEqual(rows(), [["Total Revenue", "yahoo", "123"]]);
});

test("legacy universe expansion follows only seeds attached to that directory", async (t) => {
  const { db, add, replay } = archive(t);
  await add("screener", { finance: { result: [] } }, {}, { scopeKey: "universe:US" });
  // Legacy directories froze an empty generic version when exchange evidence was missing.
  freezeMembers(db, "run", { round: 1, rawUnique: 1, matched: 0, total: 1, memberComplete: false, rankComplete: false, gaps: ["exchange"] }, []);
  db.exec(`INSERT INTO yahoo_tasks(run_id,task_key,parent_key,dataset,scope_key,variant,method,host,path,query_json,status)
    VALUES ('run','task-c1',NULL,'screener','universe:US','custom:region:0','GET','fixture','/','{}','complete'),
           ('run','seed','task-c1','symbol-seed','global:universe','symbol:AAPL','GET','fixture','/','{}','complete')`);
  await add("quote", { quoteResponse: { result: [{ symbol: "AAPL", regularMarketPrice: 42 }] } });
  await add("quote", { quoteResponse: { result: [{ symbol: "MSFT", regularMarketPrice: 99 }] } }, {}, { scopeKey: "symbol:MSFT" });
  assert.equal((await replay("universe:US")).status, "complete");
  assert.deepEqual(db.prepare("SELECT symbol FROM instruments").all().map(r => r.symbol), ["AAPL"]);
});

test("summary replay preserves primary Investing values for ratios, dividends and events", async (t) => {
  const { db, add, replay } = archive(t);
  const prior = config.primaryProvider;
  t.after(() => { config.primaryProvider = prior; });
  const summary = {
    price: { symbol: "AAPL", marketCap: 1000 },
    summaryDetail: { lastDividendValue: 1, lastDividendDate: start },
    calendarEvents: { dividendDate: start },
  };
  await add("summary", { quoteSummary: { result: [summary] } }, { modules: "price,summaryDetail,calendarEvents" });
  config.primaryProvider = "yahoo";
  assert.equal((await replay()).status, "complete");
  db.exec(`UPDATE ratios SET value='500',source='investing';
    UPDATE dividends SET amount='2',source='investing';
    UPDATE company_events SET event_date='2024-01-03',source='investing'`);
  config.primaryProvider = "investing";
  assert.equal((await replay()).status, "complete");
  assert.equal(db.prepare("SELECT value FROM ratios WHERE source='investing'").get()?.value, "500");
  assert.equal(db.prepare("SELECT amount FROM dividends WHERE source='investing'").get()?.amount, "2");
  assert.equal(db.prepare("SELECT event_date FROM company_events WHERE source='investing'").get()?.event_date, "2024-01-03");
});

test("a query scope projects only its own archived search results", async (t) => {
  const { db, add, replay } = archive(t);
  for (const q of ["Apple", "Microsoft"]) {
    await add("search", { news: [{ uuid: q, title: q }] }, { q }, { scopeKey: "query:US:en-US:" + q });
  }
  assert.equal((await replay("query:Apple")).status, "complete");
  assert.deepEqual(db.prepare("SELECT title FROM news_articles").all().map(r => r.title), ["Apple"]);
});

test("financial replay keeps newer observations and quarantines ambiguous mappings", async (t) => {
  const { db, add, replay } = archive(t);
  const financial = (value: number, date: string) => add("series", { timeseries: { result: [{
    meta: { symbol: ["AAPL"], type: ["EQT07_12M"] },
    EQT07_12M: [{ asOfDate: "2024-01-02", currencyCode: "USD", periodType: "12M", restatedValue: { raw: value } }],
  }] } }, { ...window, type: "EQT07_12M" }, { fetchedAt: date });
  // Different values within a single run are a conflict. Exercise an
  // out-of-order replay across two independent runs instead.
  await financial(100, "2026-01-02T00:00:00Z");
  assert.equal((await replay()).status, "complete");
  const older = await financial(50, "2026-01-01T00:00:00Z");
  db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
    VALUES ('old','{}','test','success',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
  db.prepare("UPDATE yahoo_captures SET run_id='old' WHERE id=?").run(older);
  db.prepare("UPDATE yahoo_capture_refs SET run_id='old' WHERE capture_id=?").run(older);
  await project(db, "old", scope);
  const revenue = () => db.prepare("SELECT value FROM financial_statements").get()?.value;
  assert.equal(revenue(), "100");
  db.exec(`INSERT INTO yahoo_field_registry VALUES ('run','EQT07_12M','12M','currency','[]','fixture');
    INSERT INTO yahoo_field_mappings VALUES ('run','EQT07_12M',NULL,1)`);
  const ambiguous = await financial(999, "2026-01-03T00:00:00Z");
  assert.notEqual((await replay(ambiguous)).status, "complete");
  assert.equal(revenue(), "100");
});

test("a mixed daily page publishes only closed sessions", async t => {
  const { db, add, replay } = archive(t);
  const data = chart("1d", [start, start + day], [11, 22]);
  Object.assign(data.chart.result[0].meta, { currentTradingPeriod: {
    regular: { start: start + day, end: start + day + 21600 },
  } });
  await add("chart", data, { ...window, interval: "1d" }, { fetchedAt: "2024-01-03T01:00:00Z" });
  assert.equal((await replay()).status, "complete");
  assert.deepEqual(db.prepare("SELECT close FROM daily_bars ORDER BY trade_date").all().map(row => row.close), ["11"]);
});

test("direct price projection records the capture receipt even without resume", async t => {
  const { db, add, replay } = archive(t);
  const id = await add("chart", chart("1d", [start], [42]), { ...window, interval: "1d" });
  assert.equal((await replay(id)).status, "complete");
  const link = db.prepare(`SELECT r.capture_id,b.yahoo_observed_at_ms FROM yahoo_projection_receipts r
    JOIN daily_bars b ON b.instrument_id=r.instrument_id JOIN yahoo_capture_refs c ON c.object_digest=r.digest
    AND c.run_id=r.run_id AND c.capture_id=r.capture_id`).get();
  assert.equal(link?.capture_id, id);
  assert.equal(link?.yahoo_observed_at_ms, Date.parse(fetchedAt));
});

test("a new quote can fill an absent Investing name without keeping a ticker placeholder", async t => {
  const { db, add, replay } = archive(t);
  const prior = config.primaryProvider;
  t.after(() => { config.primaryProvider = prior; });
  config.primaryProvider = "investing";
  await add("quote", { quoteResponse: { result: [{ symbol: "AAPL", longName: "Apple", regularMarketPrice: 42 }] } });
  assert.equal((await replay()).status, "complete");
  assert.equal(db.prepare("SELECT name FROM instruments").get()?.name, "Apple");
});

test("a malformed replacement cannot drop previous option strikes or publish a null price", async t => {
  const { add, replay, db } = archive(t);
  const leg = (strike: number, lastPrice: unknown) => ({
    contractSymbol: "AAPL240102C" + String(strike * 1000).padStart(8, "0"), expiration: start, strike, lastPrice,
  });
  const snapshot = (calls: unknown[], time: string) => add("options", {
    optionChain: { result: [{ underlyingSymbol: "AAPL", expirationDates: [start],
      options: [{ expirationDate: start, calls, puts: [] }] }] },
  }, {}, { variant: "root", fetchedAt: time });
  const first = await snapshot([leg(10, 1), leg(20, 2)], fetchedAt);
  assert.equal((await replay(first)).status, "complete");
  const bad = await snapshot([leg(10, "bad")], "2026-12-24T00:00:00Z");
  assert.equal((await replay(bad)).status, "failed");
  assert.deepEqual(db.prepare("SELECT last_price FROM options ORDER BY strike").all().map(r => r.last_price), ["1", "2"]);
});

test("a historical backfill can fill gaps without relabeling a newer price", async t => {
  const { add, replay, db } = archive(t);
  const save = async (dates: number[], currency: string, time: string) => {
    const data = chart("1d", dates, dates.map(() => currency === "USD" ? 99 : 11));
    Object.assign(data.chart.result[0].meta, { currency });
    const id = await add("chart", data, { ...window, interval: "1d" }, { fetchedAt: time });
    assert.equal((await replay(id)).status, "complete");
  };
  await save([start + day], "USD", fetchedAt);
  await save([start, start + day], "EUR", "2026-12-22T00:00:00Z");
  assert.deepEqual(db.prepare("SELECT close FROM daily_bars ORDER BY trade_date").all().map(r => r.close), ["11", "99"]);
  assert.equal(db.prepare("SELECT currency FROM instruments").get()?.currency, "USD");
});

test("an option response missing an advertised strike cannot replace a complete expiry", async t => {
  const { add, replay, db } = archive(t);
  const snapshot = (strikes: number[], time: string) => add("options", { optionChain: { result: [{
    underlyingSymbol: "AAPL", expirationDates: [start], strikes: [10, 20],
    options: [{ expirationDate: start, puts: [], calls: strikes.map(strike => ({
      contractSymbol: "AAPL240102C" + String(strike * 1000).padStart(8, "0"), expiration: start, strike,
    })) }],
  }] } }, {}, { variant: "root", fetchedAt: time });
  assert.equal((await replay(await snapshot([10, 20], fetchedAt))).status, "complete");
  const incomplete = await replay(await snapshot([10], "2026-12-24T00:00:00Z"));
  assert.match(incomplete.reasons.join(" "), /strike/i);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM options").get()?.n, 2);
});

for (const interval of ["1d", "5m"]) {
  test(`a delayed or undated quote cannot change the currency of newer ${interval} bars`, async t => {
    const { add, replay, db } = archive(t);
    const data = chart(interval, [start + 3600], [99]);
    Object.assign(data.chart.result[0].meta, { currency: "USD" });
    const bars = await add("chart", data, { ...window, interval });
    assert.equal((await replay(bars)).status, "complete");
    const currency = () => db.prepare("SELECT currency FROM instruments").get()?.currency;
    assert.equal(currency(), "USD");
    const delayed = { fetchedAt: "2026-12-24T00:00:00Z" };
    for (const regularMarketTime of [interval === "1d" ? start - day : start + 1800, undefined]) {
      const price = { symbol: "AAPL", regularMarketPrice: 11, regularMarketTime, currency: "EUR" };
      const quote = await add("quote", { quoteResponse: { result: [price] } }, {}, delayed);
      const summary = await add("summary", { quoteSummary: { result: [{ price }] } }, { modules: "price" }, delayed);
      for (const id of [quote, summary]) {
        assert.equal((await replay(id)).status, "complete");
        assert.equal(currency(), "USD");
        assert.equal(db.prepare("SELECT yahoo_quote_json FROM sync_state").get()?.yahoo_quote_json ?? null, null);
      }
    }
  });
}

function minuteFixture(t: TestContext) {
  const fixture = archive(t);
  const { db, add } = fixture;
  const bar = async (interval: string, volume: number[], offset: number, currency = "USD", price = 10) => {
    const timestamp = volume.map((_, i) => start + i * (interval === "1m" ? 60 : 300));
    const prices = volume.map(() => price);
    const meta = { symbol: "AAPL", currency, exchangeName: "NMS", dataGranularity: interval,
      tradingPeriods: [[{ start, end: start + 300 }]] };
    const quote = { open: prices, high: prices, low: prices, close: prices, volume };
    return add("chart", { chart: { result: [{ meta, timestamp, indicators: { quote: [quote] } }] } },
      { ...window, interval }, { fetchedAt: new Date(Date.parse(fetchedAt) + offset).toISOString() });
  };
  const five = () => db.prepare("SELECT volume FROM intraday_bars WHERE bar_interval='5m'").all().map(r => r.volume);
  return { ...fixture, bar, five };
}

for (const first of ["1m", "5m"]) {
  test("quarantine disputed native 5m, then restore only on agreement, first " + first, async t => {
    const { bar, db, replay, five } = minuteFixture(t);
    const one = await bar("1m", [1, 2, 3, 4, 5, 100], 1);
    const bad = await bar("5m", [19, 0], 2);
    const ids = first === "1m" ? [one, bad] : [bad, one];
    assert.equal((await replay(ids[0])).status, "complete");
    const verdict = await replay(ids[1]);
    assert.equal(verdict.status, "limited");
    assert.match(verdict.reasons.join(), /volume/);
    assert.deepEqual(five(), []);
    assert.equal(db.prepare("SELECT count(*) n FROM intraday_bars WHERE bar_interval='1m'").get()?.n, 5);
    assert.equal((await project(db, "run", bad, undefined, true)).status, "limited");
    const good = await bar("5m", [15], 3);
    assert.equal((await replay(good)).status, "complete");
    await replay(bad);
    assert.deepEqual(five(), [15]);
    assert.equal((await replay()).status, "complete", "resolved gaps must not survive scope replay");
    await replay(await bar("1m", [1, 2, 3, 4, 6], 4));
    assert.deepEqual(five(), []);
    await replay(await bar("1m", [1, 2, 3, 4, 5], 5));
    assert.deepEqual(five(), [15]);
  });
}

test("incomplete or foreign evidence cannot corroborate, matching zero volume can", async t => {
  const { db, bar, replay, five } = minuteFixture(t);
  const quality = () => db.prepare("SELECT status FROM yahoo_intraday_evidence WHERE bar_interval='5m'").get()?.status;
  await replay(await bar("5m", [0], 1));
  await replay(await bar("1m", [1, 2, 3, 4], 2));
  assert.equal(quality(), "unconfirmed");
  await replay(await bar("1m", [1, 2, 3, 4, 5], 3, "CAD"));
  assert.equal(quality(), "unconfirmed");
  await replay(await bar("1m", [0, 0, 0, 0, 0], 4));
  assert.equal(quality(), "consistent");
  assert.deepEqual(five(), [0]);
  const mismatch = await replay(await bar("5m", [0], 5, "USD", 11));
  assert.match(mismatch.reasons.join(), /open.*high.*low.*close/);
  assert.deepEqual(five(), []);
  await replay(await bar("5m", [0], 5));
  assert.equal(quality(), "conflict");
  assert.deepEqual(five(), []);
});
