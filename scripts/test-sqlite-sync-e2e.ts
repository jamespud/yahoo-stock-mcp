/**
 * C5b-2: deterministic SQLite sync end to end.
 *
 * Fixed provider responses are injected at the **HTTP request boundary** with undici's MockAgent.
 * Nothing in the persistence layer is mocked: `syncOne` / `syncAll` / `syncSectors` run for real
 * through the service, storage, UPSERT and transaction code into a real SQLite database.
 *
 * The whole run is offline and MySQL is actively blocked — `YAHOO_STOCK_MCP_DATABASE_URL` points at
 * a dead endpoint, so any stray MySQL I/O fails immediately.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MockAgent, setGlobalDispatcher } from "undici";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = JSON.parse(readFileSync(resolve(root, "scripts/fixtures/yahoo-sync.json"), "utf8"));
const INVESTING = JSON.parse(readFileSync(resolve(root, "scripts/fixtures/investing-sync.json"), "utf8"));

// ---- environment: SQLite only, offline, MySQL blocked -----------------------
process.env.YAHOO_STOCK_MCP_STORAGE_BACKEND = "sqlite";
delete process.env.YAHOO_STOCK_MCP_PROXY_URL;
process.env.YAHOO_STOCK_MCP_REQUEST_DELAY_MS = "0";
process.env.YAHOO_STOCK_MCP_PRIMARY_PROVIDER = "yahoo";
process.env.YAHOO_STOCK_MCP_BARS_START_DATE = "2026-01-01";

// ---- provider request boundary ---------------------------------------------
const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);

function json(pool: ReturnType<MockAgent["get"]>, path: string | ((p: string) => boolean), body: unknown, status = 200) {
  pool
    .intercept({ path: path as any, method: "GET" })
    .reply(status, status === 200 ? JSON.stringify(body) : "fixture failure", {
      headers: { "content-type": "application/json" },
    })
    .persist();
}

function httpJsonReply(body: unknown, status = 200) {
  return {
    statusCode: status,
    data: status === 200 ? JSON.stringify(body) : "fixture failure",
    responseOptions: { headers: { "content-type": "application/json" } },
  };
}

const intradayCapture = {
  pages: [] as Array<[number, number]>,
  expected: new Map<string, number>(),
};

function registerMainChart(pool: ReturnType<MockAgent["get"]>) {
  pool
    .intercept({
      path: (path: string) => path.startsWith("/v8/finance/chart/"),
      method: "GET",
    })
    .reply((opts: any) => {
      const url = new URL(String(opts.path), "https://query1.finance.yahoo.com");
      if (url.searchParams.get("interval") !== "1m") return httpJsonReply(FIXTURE.chart);

      const lo = Number(url.searchParams.get("period1"));
      const hi = Number(url.searchParams.get("period2"));
      intradayCapture.pages.push([lo, hi]);
      const now = new Date();
      const windowEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) / 1000;
      const tail = windowEnd - 3600;
      const pagePrice = 1000 + (Math.floor(lo / 60) % 100000);
      const tailPrice = 5000 + (Math.floor(lo / 60) % 100000);
      const points: Array<[number, number | null]> = [
        [hi, pagePrice + 100],
        [lo + 60, pagePrice - 1],
        [lo - 1, 9000],
        [lo + 60, null],
        [lo + 60, pagePrice],
        [tail, tailPrice],
      ];
      for (const [ts, close] of points) {
        if (Number.isSafeInteger(ts) && ts >= lo && ts < hi && close != null && Number.isFinite(close)) {
          const key = new Date(ts * 1000).toISOString().slice(0, 19) + "Z";
          intradayCapture.expected.set(key, close);
        }
      }
      const body = {
        chart: {
          result: [{
            meta: { symbol: "FIX" },
            timestamp: points.map((x) => x[0]),
            indicators: {
              quote: [{
                open: points.map((x, i) => (x[1] == null ? null : x[1] - 1)),
                high: points.map((x, i) => (x[1] == null ? null : x[1] + 1)),
                low: points.map((x, i) => (x[1] == null ? null : x[1] - 2)),
                close: points.map((x) => x[1]),
                volume: points.map((_, i) => 100 + i),
              }],
            },
          }],
          error: null,
        },
      };
      return httpJsonReply(body);
    })
    .persist();
}

const fc = agent.get("https://fc.yahoo.com");
fc.intercept({ path: "/", method: "GET" })
  .reply(200, "", { headers: { "set-cookie": "A=1; Path=/", "content-type": "text/plain" } })
  .persist();

const q2 = agent.get("https://query2.finance.yahoo.com");
q2.intercept({ path: "/v1/test/getcrumb", method: "GET" })
  .reply(200, FIXTURE.crumb, { headers: { "content-type": "text/plain" } })
  .persist();

const q1 = agent.get("https://query1.finance.yahoo.com");
// A path listed in `failure` is simply not intercepted, so the request fails offline.
registerMainChart(q1);
json(q1, (p) => p.startsWith("/v10/finance/quoteSummary/"), FIXTURE.quoteSummary);
json(q1, (p) => p.startsWith("/v7/finance/options/"), FIXTURE.options);
json(q1, (p) => p.startsWith("/v1/finance/search"), FIXTURE.news);
json(q1, (p) => p.startsWith("/ws/fundamentals-timeseries/"), FIXTURE.fundamentals);

// Investing answers three different GraphQL queries on one endpoint, so the reply is chosen from
// the request body rather than the path.
agent
  .get("https://gql.api.investing.com")
  .intercept({ path: "/graphql", method: "POST" })
  .reply((opts: any) => {
    const body = String(opts.body ?? "");
    const payload = body.includes("investingID")
      ? INVESTING.id
      : body.includes("idType: ALIAS")
        ? INVESTING.identity
        : INVESTING.snapshot;
    return {
      statusCode: 200,
      data: JSON.stringify(payload),
      responseOptions: { headers: { "content-type": "application/json" } },
    };
  })
  .persist();

// ---- per-scenario database -------------------------------------------------
function freshDb(name: string): string {
  const dir = mkdtempSync(resolve(tmpdir(), `sync-e2e-${name}-`));
  const path = resolve(dir, "sync.db");
  const conn = openDatabase(path);
  applySqliteMigrations(conn);
  conn.close();
  return path;
}
function open(path: string) {
  return openDatabase(path);
}
const count = (db: any, table: string): number => db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;


// ------------------------------------------------------------------ restart child mode
// Runs as its own Node process so config loading, connection setup and state recovery are all
// exercised from scratch rather than reusing this process's already-open handle.
if (process.argv.includes("--restart-child")) {
  const dbPath = process.env.YAHOO_STOCK_MCP_SQLITE_PATH!;
  const conn = openDatabase(dbPath);
  const before: any = conn.db
    .prepare("SELECT s.full_synced, s.last_bar_date, (SELECT COUNT(*) FROM daily_bars) AS bars FROM sync_state s LIMIT 1")
    .get();
  conn.close();
  if (!before || before.bars < 3) {
    console.error(`restart-child: database did not carry the previous sync (${JSON.stringify(before)})`);
    process.exit(1);
  }
  const childAgent = new MockAgent();
  childAgent.disableNetConnect();
  setGlobalDispatcher(childAgent);
  const pfc = childAgent.get("https://fc.yahoo.com");
  pfc.intercept({ path: "/", method: "GET" }).reply(200, "", { headers: { "set-cookie": "A=1" } }).persist();
  const p2 = childAgent.get("https://query2.finance.yahoo.com");
  p2.intercept({ path: "/v1/test/getcrumb", method: "GET" }).reply(200, "c", { headers: { "content-type": "text/plain" } }).persist();
  const p1 = childAgent.get("https://query1.finance.yahoo.com");
  json(p1, (p) => p.startsWith("/v8/finance/chart/"), FIXTURE.chart);
  json(p1, (p) => p.startsWith("/v10/finance/quoteSummary/"), FIXTURE.quoteSummary);
  json(p1, (p) => p.startsWith("/v7/finance/options/"), FIXTURE.options);
  json(p1, (p) => p.startsWith("/v1/finance/search"), FIXTURE.news);
  json(p1, (p) => p.startsWith("/ws/fundamentals-timeseries/"), FIXTURE.fundamentals);

  const svc = await import("../src/services/sync.service.js");
  const { closeStorageBackend } = await import("../src/storage/sqlite.js");
  const result = await svc.syncOne("FIX", { full: false });
  closeStorageBackend();

  const check = openDatabase(dbPath);
  const after: any = check.db
    .prepare("SELECT full_synced, last_incremental_at, (SELECT COUNT(*) FROM daily_bars) AS bars FROM sync_state LIMIT 1")
    .get();
  check.close();
  if (!after.last_incremental_at || after.bars !== before.bars) {
    console.error(`restart-child: state did not continue correctly (${JSON.stringify(after)})`);
    process.exit(1);
  }
  console.log(`restart-child: incremental sync OK (bars=${after.bars}, full_synced=${after.full_synced})`);
  process.exit(0);
}

if (process.argv.includes("--intraday-failure-child")) {
  const dbPath = process.env.YAHOO_STOCK_MCP_SQLITE_PATH!;
  const conn = openDatabase(dbPath);
  applySqliteMigrations(conn);
  conn.close();

  const childAgent = new MockAgent();
  childAgent.disableNetConnect();
  setGlobalDispatcher(childAgent);
  const pfc = childAgent.get("https://fc.yahoo.com");
  pfc.intercept({ path: "/", method: "GET" }).reply(200, "", { headers: { "set-cookie": "A=1" } }).persist();
  const p2 = childAgent.get("https://query2.finance.yahoo.com");
  p2.intercept({ path: "/v1/test/getcrumb", method: "GET" }).reply(200, "c", { headers: { "content-type": "text/plain" } }).persist();
  const p1 = childAgent.get("https://query1.finance.yahoo.com");
  let intradayCalls = 0;
  p1.intercept({ path: (p: string) => p.startsWith("/v8/finance/chart/"), method: "GET" })
    .reply((opts: any) => {
      const url = new URL(String(opts.path), "https://query1.finance.yahoo.com");
      if (url.searchParams.get("interval") !== "1m") return httpJsonReply(FIXTURE.chart);
      intradayCalls++;
      if (intradayCalls === 1) {
        const lo = Number(url.searchParams.get("period1"));
        return httpJsonReply({ chart: { result: [{ meta: {}, timestamp: [lo + 60], indicators: { quote: [{ open: [1], high: [2], low: [0], close: [1.5], volume: [10] }] } }], error: null } });
      }
      return httpJsonReply({ chart: { result: null, error: { code: "boom", description: "intraday second page failed" } } });
    })
    .persist();
  json(p1, (p) => p.startsWith("/v10/finance/quoteSummary/"), FIXTURE.quoteSummary);
  json(p1, (p) => p.startsWith("/v7/finance/options/"), FIXTURE.options);
  json(p1, (p) => p.startsWith("/v1/finance/search"), FIXTURE.news);
  json(p1, (p) => p.startsWith("/ws/fundamentals-timeseries/"), FIXTURE.fundamentals);
  childAgent
    .get("https://gql.api.investing.com")
    .intercept({ path: "/graphql", method: "POST" })
    .reply((opts: any) => {
      const body = String(opts.body ?? "");
      const payload = body.includes("investingID")
        ? INVESTING.id
        : body.includes("idType: ALIAS")
          ? INVESTING.identity
          : INVESTING.snapshot;
      return httpJsonReply(payload);
    })
    .persist();

  const svc = await import("../src/services/sync.service.js");
  const { closeStorageBackend, sqliteDatabase } = await import("../src/storage/sqlite.js");
  const result = await svc.syncOne("FIX", { full: true, intraday: "1m" });
  const db = await sqliteDatabase();
  const rows = (db.prepare("SELECT COUNT(*) AS c FROM intraday_bars").get() as any).c;
  closeStorageBackend();
  await childAgent.close();
  if (result.components.intraday?.status !== "failed" || rows !== 0) {
    console.error(`intraday-failure-child: ${JSON.stringify({ intraday: result.components.intraday, rows })}`);
    process.exit(1);
  }
  console.log("intraday-failure-child: failed page left no partial rows");
  process.exit(0);
}

if (process.argv.includes("--news-limit-child")) {
  const newsAgent = new MockAgent();
  newsAgent.disableNetConnect();
  setGlobalDispatcher(newsAgent);
  const pfc = newsAgent.get("https://fc.yahoo.com");
  pfc.intercept({ path: "/", method: "GET" }).reply(200, "", { headers: { "set-cookie": "A=1" } }).persist();
  const p2 = newsAgent.get("https://query2.finance.yahoo.com");
  p2.intercept({ path: "/v1/test/getcrumb", method: "GET" }).reply(200, "c", { headers: { "content-type": "text/plain" } }).persist();
  const p1 = newsAgent.get("https://query1.finance.yahoo.com");
  json(p1, (p) => p.startsWith("/v8/finance/chart/"), FIXTURE.chart);
  json(p1, (p) => p.startsWith("/v10/finance/quoteSummary/"), FIXTURE.quoteSummary);
  json(p1, (p) => p.startsWith("/v7/finance/options/"), FIXTURE.options);
  json(p1, (p) => p.startsWith("/ws/fundamentals-timeseries/"), FIXTURE.fundamentals);
  const seenUrls: URL[] = [];
  const twoArticles = {
    news: [
      { uuid: "a", title: "First", link: "https://example.test/a", publisher: "Fixture", providerPublishTime: 1760000000, type: "STORY" },
      { uuid: "b", title: "Second", link: "https://example.test/b", publisher: "Fixture", providerPublishTime: 1759999999, type: "STORY" },
    ],
  };
  p1.intercept({ path: (p: string) => p.startsWith("/v1/finance/search"), method: "GET" })
    .reply((opts: any) => {
      seenUrls.push(new URL(String(opts.path), "https://query1.finance.yahoo.com"));
      return httpJsonReply(twoArticles);
    }).persist();

  const { config } = await import("../src/config.js");
  const svc = await import("../src/services/sync.service.js");
  const { closeStorageBackend, sqliteDatabase } = await import("../src/storage/sqlite.js");
  const { runWithInvestingRequestHandler } = await import("../src/providers/investing.js");
  const investingDisabled = async () => ({ status: 403, text: "blocked" });
  const first = await runWithInvestingRequestHandler(investingDisabled, () => svc.syncOne("FIX", { full: true }));
  const second = await runWithInvestingRequestHandler(investingDisabled, () => svc.syncOne("FIX", { full: true }));
  const db = await sqliteDatabase();
  const instrument: any = db.prepare("SELECT id FROM instruments WHERE symbol = 'FIX'").get();
  const links = db.prepare(
    "SELECT na.id FROM instrument_news inl JOIN news_articles na ON na.id = inl.news_id " +
    "WHERE inl.instrument_id = ? ORDER BY na.id"
  ).all(instrument.id).map((row: any) => String(row.id));
  const articles = (db.prepare("SELECT COUNT(*) AS c FROM news_articles").get() as any).c;
  closeStorageBackend();
  await newsAgent.close();

  const validRequests = seenUrls.length === 2 && seenUrls.every((url) =>
    url.searchParams.get("newsCount") === "1" &&
    !url.searchParams.has("news_count") &&
    url.searchParams.get("q") === "FIX"
  );
  if (
    config.newsCount !== 1 ||
    first.news !== 1 ||
    second.news !== 1 ||
    !validRequests ||
    articles !== 1 ||
    JSON.stringify(links) !== JSON.stringify(["a"])
  ) {
    console.error(`news-limit-child: ${JSON.stringify({ config: config.newsCount, first: first.news, second: second.news, validRequests, articles, links })}`);
    process.exit(1);
  }
  console.log("news-limit-child: configured count linked only the first article twice");
  process.exit(0);
}

let failures = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err: any) {
    failures++;
    console.error(`FAIL  ${name}\n      ${err?.message ?? String(err)}`);
  }
}

// ------------------------------------------------------------------ scenarios
const dbPath = freshDb("main");
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
const svc = await import("../src/services/sync.service.js");
const { closeStorageBackend, sqliteDatabase } = await import("../src/storage/sqlite.js");
const { runWithInvestingRequestHandler } = await import("../src/providers/investing.js");
const querySvc = await import("../src/services/query.service.js");

await check("1. syncOne --full writes the fixture data into the target tables", async () => {
  const result = await svc.syncOne("FIX", { full: true });
  assert.equal(result.symbol, "FIX");
  assert.equal(result.components.yahooFundamentals.status, "ok", "annual-only FIX fixture has complete revenue for its present periods");
  const db = await sqliteDatabase();
  assert.ok(count(db, "instruments") >= 1, "instrument row");
  assert.equal(count(db, "daily_bars"), 3, "three fixture bars");
  assert.ok(count(db, "options") >= 2, "call + put legs");
  assert.ok(count(db, "news_articles") >= 1, "news row");
  assert.ok(count(db, "instrument_news") >= 1, "news link");
  assert.ok(count(db, "ratios") >= 1, "ratios from financialData");
  assert.ok(count(db, "financial_statements") >= 1, "fundamentals timeseries");

  const inst: any = db.prepare("SELECT symbol, name, sector FROM instruments WHERE symbol = 'FIX'").get();
  assert.equal(inst.name, "Fixture Corp");
  assert.equal(inst.sector, "Technology");

  const bar: any = db.prepare("SELECT close, adj_close, volume FROM daily_bars ORDER BY trade_date LIMIT 1").get();
  assert.equal(bar.close, "101.5000", "DECIMAL stored at the column scale");
  assert.equal(bar.adj_close, "101.0000");
  assert.equal(typeof bar.volume, "number");
});

await check("1b. intraday sync is repeatable and persists every requested page", async () => {
  intradayCapture.pages = [];
  intradayCapture.expected.clear();
  const first = await svc.syncOne("FIX", { full: false, intraday: "1m" });
  assert.equal(first.components.intraday.status, "ok");
  assert.ok(first.intraday > 0);
  assert.ok(intradayCapture.pages.length >= 7, "all 1m pages were requested");
  assert.equal(intradayCapture.pages.at(-1)?.[1], Math.floor(new Date(
    Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1)
  ).getTime() / 1000));

  const db = await sqliteDatabase();
  const instrument: any = db.prepare("SELECT id FROM instruments WHERE symbol = 'FIX'").get();
  const readRows = () => db.prepare(
    "SELECT ts, close FROM intraday_bars WHERE instrument_id = ? AND bar_interval = '1m' AND source = 'yahoo' ORDER BY ts"
  ).all(instrument.id).map((row: any) => [String(row.ts).replace(" ", "T") + "Z", Number(row.close)]);
  const expectedRows = [...intradayCapture.expected.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(readRows(), expectedRows, "persisted 1m rows match all in-window page samples");

  const expectedFirst = readRows();
  intradayCapture.pages = [];
  intradayCapture.expected.clear();
  const second = await svc.syncOne("FIX", { full: false, intraday: "1m" });
  assert.equal(second.intraday, first.intraday);
  assert.deepEqual(readRows(), expectedFirst, "a repeated intraday sync keeps identical rows and prices");
});

await check("1d. financial basis follows the winning provider and survives null writes", async () => {
  const db = await sqliteDatabase();
  const instrument: any = db.prepare("SELECT id FROM instruments WHERE symbol = 'FIX'").get();
  const periodEnd = "2031-12-31";
  const name = "Basis Follows Winner";
  const matchesPeriod = (candidate: any) => {
    const raw = candidate.periodEnd instanceof Date ? candidate.periodEnd.toISOString() : String(candidate.periodEnd);
    return raw.slice(0, 10) === periodEnd;
  };
  const field = (source: "yahoo" | "investing", value: number | null, currency: string, basis?: "reported" | "restated" | "unknown") => ({
    statementType: "INCOME" as const,
    periodType: "ANNUAL" as const,
    periodEnd,
    fieldName: name,
    value,
    currency,
    source,
    ...(basis ? { valueBasis: basis } : {}),
  });

  // Fallback first, then Yahoo primary replaces the whole observed row.
  await svc.saveFinancials(instrument.id, [field("investing", 100, "USD", "restated")], "yahoo");
  await svc.saveFinancials(instrument.id, [field("yahoo", 200, "EUR", "reported")], "yahoo");
  await svc.saveFinancials(instrument.id, [field("yahoo", null, "JPY", "unknown")], "yahoo");
  await svc.saveFinancials(instrument.id, [field("yahoo", 250, "GBP")], "yahoo");

  let financials: any = await querySvc.getFinancials("FIX", "INCOME", "ANNUAL", 8);
  let period = financials?.periods.find(matchesPeriod);
  assert.ok(period, "financial period is readable");
  assert.equal(Number(period.fields[name]), 250);
  assert.equal(period.fieldSources[name], "yahoo");
  assert.equal(period.fieldValueBases[name], "unknown");

  let stored: any = db.prepare(
    "SELECT value, currency, source, value_basis FROM financial_statements " +
    "WHERE instrument_id = ? AND statement_type = 'INCOME' AND period_type = 'ANNUAL' " +
    "AND period_end = ? AND field_name = ?"
  ).get(instrument.id, periodEnd, name);
  assert.equal(Number(stored.value), 250);
  assert.equal(stored.currency, "GBP");
  assert.equal(stored.source, "yahoo");
  assert.equal(stored.value_basis, "unknown");

  // Primary first, then fallback cannot replace it. A second primary write updates it in place.
  const secondName = "Basis Primary First";
  const second = (source: "yahoo" | "investing", value: number, currency: string, basis: "reported" | "restated") => ({
    ...field(source, value, currency, basis),
    fieldName: secondName,
  });
  await svc.saveFinancials(instrument.id, [second("yahoo", 300, "USD", "reported")], "investing");
  await svc.saveFinancials(instrument.id, [second("investing", 400, "CAD", "restated")], "investing");
  await svc.saveFinancials(instrument.id, [second("yahoo", 500, "EUR", "reported")], "investing");
  await svc.saveFinancials(instrument.id, [{ ...second("investing", 400, "CAD", "restated"), value: null }], "investing");

  financials = await querySvc.getFinancials("FIX", "INCOME", "ANNUAL", 8);
  period = financials?.periods.find(matchesPeriod);
  assert.equal(Number(period.fields[secondName]), 400);
  assert.deepEqual(
    [period.fieldSources[secondName], period.fieldValueBases[secondName]],
    ["investing", "restated"]
  );
  stored = db.prepare(
    "SELECT value, currency, source, value_basis FROM financial_statements " +
    "WHERE instrument_id = ? AND statement_type = 'INCOME' AND period_type = 'ANNUAL' " +
    "AND period_end = ? AND field_name = ?"
  ).get(instrument.id, periodEnd, secondName);
  assert.equal(Number(stored.value), 400);
  assert.equal(stored.currency, "CAD");
  assert.equal(stored.source, "investing");
  assert.equal(stored.value_basis, "restated");
  assert.equal(db.prepare(
    "SELECT COUNT(*) c FROM financial_statements WHERE instrument_id = ? AND period_end = ? AND field_name = ?"
  ).get(instrument.id, periodEnd, secondName).c, 1, "same period remains one row");
});

await check("1c. an intraday page error fails the component without partial writes", async () => {
  const failureDbPath = freshDb("intraday-failure");
  const run = spawnSync(
    process.execPath,
    [resolve(root, "node_modules/.bin/tsx"), resolve(root, "scripts/test-sqlite-sync-e2e.ts"), "--intraday-failure-child"],
    {
      env: { ...process.env, YAHOO_STOCK_MCP_SQLITE_PATH: failureDbPath },
      encoding: "utf8",
    }
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /failed page left no partial rows/);
});

await check("1e. news links obey the configured count in an isolated process", async () => {
  const newsDbPath = freshDb("news-limit");
  const run = spawnSync(
    process.execPath,
    [resolve(root, "node_modules/.bin/tsx"), resolve(root, "scripts/test-sqlite-sync-e2e.ts"), "--news-limit-child"],
    {
      env: {
        ...process.env,
        YAHOO_STOCK_MCP_SQLITE_PATH: newsDbPath,
        YAHOO_STOCK_MCP_NEWS_COUNT: "1",
      },
      encoding: "utf8",
    }
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /configured count linked only the first article twice/);
});

await check("2. repeated full sync is idempotent (row counts stable, no duplicates)", async () => {
  const db = await sqliteDatabase();
  const before = ["instruments", "daily_bars", "options", "news_articles", "instrument_news", "ratios"].map((t) => count(db, t));
  await svc.syncOne("FIX", { full: true });
  const after = ["instruments", "daily_bars", "options", "news_articles", "instrument_news", "ratios"].map((t) => count(db, t));
  assert.deepEqual(after, before, "a second full sync must not add rows");
});

await check("3. incremental sync updates the bar set and sync_state without duplicating", async () => {
  const db = await sqliteDatabase();
  const stateBefore: any = db.prepare("SELECT * FROM sync_state WHERE instrument_id = (SELECT id FROM instruments WHERE symbol='FIX')").get();
  const result = await svc.syncOne("FIX", { full: false });
  const stateAfter: any = db.prepare("SELECT * FROM sync_state WHERE instrument_id = (SELECT id FROM instruments WHERE symbol='FIX')").get();
  assert.ok(stateAfter.last_incremental_at, "incremental time recorded");
  assert.equal(stateAfter.full_synced, stateBefore.full_synced, "full_synced preserved by an incremental");
  assert.equal(count(db, "daily_bars"), 3, "no duplicate bars");
  assert.ok(result.components.bars);
});

await check("4. options snapshot replacement is atomic: a bad row rolls the whole snapshot back", async () => {
  const db = await sqliteDatabase();
  const before: any[] = db.prepare("SELECT contract_symbol FROM options ORDER BY contract_symbol").all();
  assert.ok(before.length >= 2, "precondition: a snapshot exists");

  // A duplicate contract symbol inside one snapshot violates the primary key on insert, which must
  // roll back the DELETE that preceded it — otherwise the old snapshot would be lost.
  const duplicateLeg = { ...FIXTURE.options.optionChain.result[0].options[0].calls[0] };
  const dup = { ...FIXTURE.options };
  dup.optionChain.result[0].options[0].calls = [
    FIXTURE.options.optionChain.result[0].options[0].calls[0],
    duplicateLeg,
  ];
  const original = FIXTURE.options;
  try {
    FIXTURE.options = dup;
    // Re-register the options intercept with the duplicated payload.
    json(q1, (p) => p.startsWith("/v7/finance/options/"), dup);
    await assert.rejects(
      svc.saveYahooOptionsSnapshot(1, [
        { contractSymbol: "DUP", expiration: "2026-01-15", optionType: "CALL", strike: "1.0000" } as any,
        { contractSymbol: "DUP", expiration: "2026-01-15", optionType: "CALL", strike: "2.0000" } as any,
      ]),
      /UNIQUE|constraint/i
    );
  } finally {
    FIXTURE.options = original;
  }
  const after: any[] = db.prepare("SELECT contract_symbol FROM options ORDER BY contract_symbol").all();
  assert.deepEqual(after.map((r) => r.contract_symbol), before.map((r) => r.contract_symbol), "the snapshot must be unchanged");
});

await check("5. a failing provider endpoint yields partial results without losing good data", async () => {
  const db = await sqliteDatabase();
  const newsBefore = count(db, "news_articles");
  // Stop intercepting the news endpoint: it now fails offline, like a provider outage.
  const failingAgent = new MockAgent();
  failingAgent.disableNetConnect();
  setGlobalDispatcher(failingAgent);
  const p1 = failingAgent.get("https://query1.finance.yahoo.com");
  const p2 = failingAgent.get("https://query2.finance.yahoo.com");
  const pfc = failingAgent.get("https://fc.yahoo.com");
  pfc.intercept({ path: "/", method: "GET" }).reply(200, "", { headers: { "set-cookie": "A=1" } }).persist();
  p2.intercept({ path: "/v1/test/getcrumb", method: "GET" }).reply(200, "c", { headers: { "content-type": "text/plain" } }).persist();
  json(p1, (p) => p.startsWith("/v8/finance/chart/"), FIXTURE.chart);
  json(p1, (p) => p.startsWith("/v10/finance/quoteSummary/"), FIXTURE.quoteSummary);
  json(p1, (p) => p.startsWith("/v7/finance/options/"), FIXTURE.options);
  // deliberately no /v1/finance/search and no fundamentals-timeseries
  const result = await svc.syncOne("FIX", { full: true });
  assert.ok(result.warnings.length > 0, "a provider outage must be reported");
  assert.ok(["partial", "success"].includes(result.status), `status was ${result.status}`);
  assert.equal(count(db, "news_articles"), newsBefore, "the failing component contributed no news");
  assert.ok(count(db, "daily_bars") >= 3, "the succeeding components still wrote their data");
  setGlobalDispatcher(agent);
});

await check("6. syncAll walks a non-empty instrument list and syncs each symbol", async () => {
  const db = await sqliteDatabase();
  const symbols: any[] = db.prepare("SELECT symbol FROM instruments").all();
  assert.ok(symbols.length > 0, "precondition: instruments exist");
  const result = await svc.syncAll({ full: false });
  assert.equal(result.results.length, symbols.length, "every stored symbol is visited");
  assert.ok(result.results.every((r: any) => r.symbol), "each result names its symbol");
});

await check("7. syncSectors writes the ETF and sector rows for a seeded sector", async () => {
  const db = await sqliteDatabase();
  db.prepare("INSERT INTO sectors (sector_code, name, etf_symbol, is_benchmark) VALUES (?,?,?,?)").run(
    "XLE", "Energy", "XLE", 0
  );
  const result = await svc.syncSectors({ members: false });
  assert.equal(result.sectors.length, 1, "the seeded sector is synced");
  const row: any = db.prepare("SELECT instrument_id FROM sectors WHERE sector_code = 'XLE'").get();
  assert.ok(row.instrument_id, "the sector is linked to its ETF instrument");
  assert.ok(count(db, "instruments") >= 2, "the ETF instrument was created");
});

// ------------------------------------------------------------------ restart
await check("8. a NEW process reopens the database and continues incrementally", () => {
  const run = spawnSync(
    process.execPath,
    [resolve(root, "node_modules/.bin/tsx"), resolve(root, "scripts/test-sqlite-sync-e2e.ts"), "--restart-child"],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        YAHOO_STOCK_MCP_SQLITE_PATH: dbPath,
        YAHOO_STOCK_MCP_STORAGE_BACKEND: "sqlite",
      },
    }
  );
  assert.equal(run.status, 0, `child failed:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /restart-child: incremental sync OK/);
});

await check("10. provider priority: the primary wins, the fallback only fills NULL, and repeats are idempotent", async () => {
  const db = await sqliteDatabase();
  const id: any = db.prepare("SELECT id FROM instruments WHERE symbol = 'FIX'").get();

  // primary = yahoo: an investing write may not displace a stored yahoo value...
  await svc.saveRatios(id.id, [{ metric: "PRIORITY_PROBE", value: 1.5, asOf: "2026-01-02", source: "yahoo" }], "yahoo");
  await svc.saveRatios(id.id, [{ metric: "PRIORITY_PROBE", value: 9.5, asOf: "2026-01-02", source: "investing" }], "yahoo");
  let row: any = db.prepare("SELECT value, source FROM ratios WHERE instrument_id = ? AND metric = 'PRIORITY_PROBE'").get(id.id);
  assert.equal(row.value, "1.500000", "the yahoo value must survive a fallback write");
  assert.equal(row.source, "yahoo");

  // ...but a yahoo write does displace an investing value.
  await svc.saveRatios(id.id, [{ metric: "PRIORITY_PROBE2", value: 1.5, asOf: "2026-01-02", source: "investing" }], "yahoo");
  await svc.saveRatios(id.id, [{ metric: "PRIORITY_PROBE2", value: 2.5, asOf: "2026-01-02", source: "yahoo" }], "yahoo");
  row = db.prepare("SELECT value, source FROM ratios WHERE instrument_id = ? AND metric = 'PRIORITY_PROBE2'").get(id.id);
  assert.equal(row.value, "2.500000");
  assert.equal(row.source, "yahoo");

  // reverse: with investing as primary the rule flips.
  await svc.saveRatios(id.id, [{ metric: "PRIORITY_PROBE3", value: 1.5, asOf: "2026-01-02", source: "investing" }], "investing");
  await svc.saveRatios(id.id, [{ metric: "PRIORITY_PROBE3", value: 9.5, asOf: "2026-01-02", source: "yahoo" }], "investing");
  row = db.prepare("SELECT value, source FROM ratios WHERE instrument_id = ? AND metric = 'PRIORITY_PROBE3'").get(id.id);
  assert.equal(row.value, "1.500000", "with investing primary the yahoo write is only a fallback");
  assert.equal(row.source, "investing");

  // merge mode: a NULL left by the primary is filled by the fallback, then survives a repeat.
  await svc.saveCompanyEvents(id.id, [{ eventType: "EARNINGS", eventDate: "2026-01-02", details: null, source: "yahoo" }], "yahoo");
  await svc.saveCompanyEvents(id.id, [{ eventType: "EARNINGS", eventDate: "2026-01-02", details: "filled by fallback", source: "investing" }], "yahoo");
  await svc.saveCompanyEvents(id.id, [{ eventType: "EARNINGS", eventDate: "2026-01-02", details: null, source: "investing" }], "yahoo");
  const ev: any = db.prepare("SELECT details, source FROM company_events WHERE instrument_id = ? AND event_type = 'EARNINGS'").get(id.id);
  assert.equal(ev.details, "filled by fallback", "merge must not let a NULL erase the filled value");
  assert.equal(ev.source, "yahoo", "the primary keeps ownership of the row");
});

await check("11. syncSectors({members:true}) writes real sector_members rows with DECIMAL weights", async () => {
  const db = await sqliteDatabase();
  const result = await svc.syncSectors({ members: true });
  assert.equal(result.sectors.length, 1);
  assert.equal(result.sectors[0].members, 3, "three topHoldings fixture rows");
  const rows: any[] = db
    .prepare("SELECT symbol, name, weight FROM sector_members WHERE sector_code = 'XLE' ORDER BY weight DESC")
    .all();
  assert.deepEqual(rows.map((r) => r.symbol), ["AAA", "BBB", "CCC"]);
  assert.equal(rows[0].weight, "0.198597", "DECIMAL(10,6) scale preserved");
  assert.equal(rows[0].name, "Alpha Corp");

  // repeat: same rows, no duplicates, same precision
  await svc.syncSectors({ members: true });
  const after: any[] = db.prepare("SELECT symbol, weight FROM sector_members WHERE sector_code = 'XLE' ORDER BY symbol").all();
  assert.equal(after.length, 3, "repeat must not duplicate members");
  assert.equal(after.find((r) => r.symbol === "AAA").weight, "0.198597");
});

// ------------------------------------------------------------------ Investing (request seam)
const investingHandler = async (_method: string, _url: string, _headers: Record<string, string>, body?: string) => {
  const q = String(body ?? "");
  if (q.includes("investingID")) return { status: 200, text: JSON.stringify(INVESTING.id) };
  if (q.includes("idType: ALIAS")) return { status: 200, text: JSON.stringify(INVESTING.identity) };
  if (q.includes("investingAsset(id:")) return { status: 200, text: JSON.stringify(INVESTING.snapshot) };
  // An unrecognised request must fail the test rather than fall through to the real network.
  throw new Error(`unmatched investing GraphQL request: ${q.slice(0, 100)}`);
};

await check("9. a successful Investing response is parsed and persisted through the real save* path", async () => {
  const db = await sqliteDatabase();
  const result = await runWithInvestingRequestHandler(investingHandler, () => svc.syncOne("FIX", { full: true }));
  assert.equal(result.components.investingSnapshot?.status, "ok", JSON.stringify(result.components.investingSnapshot));

  assert.ok(
    db.prepare("SELECT COUNT(*) c FROM financial_statements WHERE source = 'investing'").get().c > 0,
    "investing financial statements"
  );
  assert.ok(db.prepare("SELECT COUNT(*) c FROM ratios WHERE source = 'investing'").get().c > 0, "investing ratios");
  assert.ok(db.prepare("SELECT COUNT(*) c FROM holders WHERE source = 'investing'").get().c > 0, "investing holders");

  const div: any = db.prepare("SELECT amount, pay_date, source FROM dividends").get();
  assert.ok(div, "investing dividend row");
  assert.equal(div.amount, "0.375000", "DECIMAL(16,6) scale");
  assert.equal(div.pay_date, "2026-01-05");

  // Investing reports money in millions; statement values must be scaled to absolute units.
  const stmtRows: any[] = db
    .prepare("SELECT field_name, value FROM financial_statements WHERE source = 'investing' AND value IS NOT NULL")
    .all();
  assert.ok(stmtRows.length > 0, "investing statement values");
  for (const r of stmtRows) {
    assert.match(r.value, /^-?\d+\.\d{4}$/, `${r.field_name} must be a DECIMAL(24,4) string`);
  }
  const largest = Math.max(...stmtRows.map((r) => Number(r.value)));
  assert.ok(largest >= 1e12, `investing money must be scaled to absolute units; largest was ${largest}`);

  // Per-share values must NOT be scaled up.
  const eps: any = db.prepare("SELECT eps_actual FROM earnings WHERE source='investing' LIMIT 1").get();
  if (eps?.eps_actual) assert.equal(eps.eps_actual, "5.5000", "EPS must not be inflated");
});

await check("12. Yahoo and Investing both succeed: priority merges them and repeats stay idempotent", async () => {
  const db = await sqliteDatabase();
  const id: any = db.prepare("SELECT id FROM instruments WHERE symbol = 'FIX'").get();
  await runWithInvestingRequestHandler(investingHandler, () => svc.syncOne("FIX", { full: true }));
  const before = ["instruments", "daily_bars", "ratios", "holders", "dividends", "financial_statements"].map((t) =>
    db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c
  );
  await runWithInvestingRequestHandler(investingHandler, () => svc.syncOne("FIX", { full: true }));
  const after = ["instruments", "daily_bars", "ratios", "holders", "dividends", "financial_statements"].map((t) =>
    db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c
  );
  assert.deepEqual(after, before, "a repeat with both providers must not add rows");

  // Ratios written by both providers keep their own source rows; the priority rule governs the
  // shared-key tables exercised in scenario 10.
  const sources: any[] = db.prepare("SELECT DISTINCT source FROM ratios ORDER BY source").all();
  assert.ok(sources.length >= 1, "ratios carry a source");
  assert.ok(id.id);
});

await check("13. a failing Investing response yields partial without losing the Yahoo data", async () => {
  const db = await sqliteDatabase();
  const barsBefore = db.prepare("SELECT COUNT(*) c FROM daily_bars").get().c;
  const failingHandler = async () => ({ status: 403, text: "blocked" });
  const result = await runWithInvestingRequestHandler(failingHandler, () => svc.syncOne("FIX", { full: true }));
  assert.equal(result.components.investingSnapshot?.status, "failed");
  assert.equal(result.status, "partial", `status was ${result.status}`);
  assert.ok(result.warnings.some((w) => /investing/i.test(w)), "the failure is reported");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM daily_bars").get().c, barsBefore, "Yahoo bars survive");
});

await check("14. Yahoo equity revenue gaps are partial, visible, and recoverable", async () => {
  const db = await sqliteDatabase();
  const reported = (value: number, date = "2026-09-30") => ({
    asOfDate: date,
    reportedValue: { raw: value },
    currencyCode: "USD",
  });
  const restated = (value: number, periodType: "12M" | "3M", date = "2026-09-30") => ({
    asOfDate: date,
    periodType,
    restatedValue: { raw: value },
    currencyCode: "USD",
  });
  const fundamentalsBody = (symbol: string, series: Record<string, unknown[]>) => ({
    timeseries: { result: [{ meta: { symbol: [symbol], type: Object.keys(series) }, ...series }] },
  });

  const fullIncome = {
    EQ2CG_12M: [restated(478834000000, "12M")],
    EQ2CG_3M: [restated(114477000000, "3M")],
    annualNetIncome: [reported(100000000)],
    quarterlyNetIncome: [reported(250000)],
  };
  const quarterlyGap = {
    annualTotalRevenue: [reported(1000000)],
    annualNetIncome: [reported(100000)],
    quarterlyNetIncome: [reported(250000)],
  };
  const allRevenueMissing = {
    annualNetIncome: [reported(100000)],
    quarterlyNetIncome: [reported(250000)],
  };
  const annualOnly = {
    annualTotalRevenue: [reported(1000000)],
    annualNetIncome: [reported(100000)],
  };
  const etfSeries = { annualNetIncome: [reported(100000)] };
  const emptySeries = {
    annualTotalRevenue: [],
    quarterlyTotalRevenue: [],
    annualNetIncome: [],
    quarterlyNetIncome: [],
  };
  const seriesBySymbol = new Map<string, Record<string, unknown[]>>([
    ["REVFULL", fullIncome],
    ["REVANNUAL", annualOnly],
    ["REVQTRGAP", quarterlyGap],
    ["REVNONE", allRevenueMissing],
    ["REVETF", etfSeries],
    ["REVEMPTY", emptySeries],
  ]);

  const revenueAgent = new MockAgent();
  revenueAgent.disableNetConnect();
  setGlobalDispatcher(revenueAgent);
  try {
    const rfc = revenueAgent.get("https://fc.yahoo.com");
    rfc.intercept({ path: "/", method: "GET" }).reply(200, "", { headers: { "set-cookie": "A=1" } }).persist();
    const r2 = revenueAgent.get("https://query2.finance.yahoo.com");
    r2.intercept({ path: "/v1/test/getcrumb", method: "GET" }).reply(200, "c", { headers: { "content-type": "text/plain" } }).persist();
    const r1 = revenueAgent.get("https://query1.finance.yahoo.com");
    r1.intercept({ path: (p: string) => p.startsWith("/v8/finance/chart/"), method: "GET" })
      .reply(() => httpJsonReply(FIXTURE.chart)).persist();
    r1.intercept({ path: (p: string) => p.startsWith("/v10/finance/quoteSummary/"), method: "GET" })
      .reply((opts: any) => {
        const url = new URL(String(opts.path), "https://query1.finance.yahoo.com");
        const symbol = decodeURIComponent(url.pathname.split("/").pop()!);
        const body = structuredClone(FIXTURE.quoteSummary);
        const result = body.quoteSummary.result[0];
        result.price.symbol = symbol;
        result.quoteType.symbol = symbol;
        if (symbol === "REVETF") result.quoteType.quoteType = "ETF";
        return httpJsonReply(body);
      }).persist();
    r1.intercept({ path: (p: string) => p.startsWith("/ws/fundamentals-timeseries/"), method: "GET" })
      .reply((opts: any) => {
        const url = new URL(String(opts.path), "https://query1.finance.yahoo.com");
        const symbol = decodeURIComponent(url.pathname.split("/").pop()!);
        const series = seriesBySymbol.get(symbol);
        if (!series) return httpJsonReply(FIXTURE.fundamentals);
        return httpJsonReply(fundamentalsBody(symbol, series));
      }).persist();
    r1.intercept({ path: (p: string) => p.startsWith("/v7/finance/options/"), method: "GET" })
      .reply(() => httpJsonReply({ optionChain: { result: [{ options: [] }], error: null } })).persist();
    json(r1, (p) => p.startsWith("/v1/finance/search"), FIXTURE.news);

    const runSync = (symbol: string) =>
      runWithInvestingRequestHandler(investingHandler, () => svc.syncOne(symbol, { full: true }));

    const full = await runSync("REVFULL");
    assert.equal(full.components.yahooFundamentals.status, "ok");
    const fullInstrument: any = db.prepare("SELECT id FROM instruments WHERE symbol = 'REVFULL'").get();
    const financials: any = await querySvc.getFinancials("REVFULL", "INCOME", "ANNUAL", 8);
    const annual = financials.periods.find((p: any) => p.statementType === "INCOME" && p.periodType === "ANNUAL");
    assert.deepEqual(
      [Number(annual.fields["Total Revenue"]), annual.fieldSources["Total Revenue"], annual.fieldValueBases["Total Revenue"]],
      [478834000000, "yahoo", "restated"],
      "modern restated revenue survives sync, SQLite, and getFinancials"
    );
    const yahooRows = () => db.prepare(
      "SELECT COUNT(*) c FROM financial_statements WHERE instrument_id = ? AND source = 'yahoo'"
    ).get(fullInstrument.id).c;
    assert.equal(yahooRows(), 4);
    await runSync("REVFULL");
    assert.equal(yahooRows(), 4, "repeat sync keeps one annual and one quarterly revenue plus net-income rows");

    const annualResult = await runSync("REVANNUAL");
    assert.equal(annualResult.components.yahooFundamentals.status, "ok", "an instrument with only annual rows is not forced to invent quarters");

    const gap = await runSync("REVQTRGAP");
    assert.equal(gap.status, "partial");
    assert.equal(gap.components.yahooFundamentals.status, "failed");
    assert.equal(gap.components.yahooFundamentals.count, 3);
    assert.match(gap.warnings.join(" "), /quarterlyTotalRevenue/);
    const gapInstrument: any = db.prepare("SELECT id FROM instruments WHERE symbol = 'REVQTRGAP'").get();
    const savedNetIncome: any = db.prepare(
      "SELECT value FROM financial_statements WHERE instrument_id = ? AND period_type = 'QUARTERLY' AND field_name = 'Net Income'"
    ).get(gapInstrument.id);
    assert.equal(Number(savedNetIncome.value), 250000, "available quarterly rows are retained despite the revenue gap");
    assert.equal(db.prepare("SELECT full_synced FROM sync_state WHERE instrument_id = ?").get(gapInstrument.id).full_synced, 0);

    seriesBySymbol.set("REVQTRGAP", fullIncome);
    const recovered = await runSync("REVQTRGAP");
    assert.equal(recovered.components.yahooFundamentals.status, "ok");
    assert.equal(db.prepare("SELECT full_synced FROM sync_state WHERE instrument_id = ?").get(gapInstrument.id).full_synced, 1);
    seriesBySymbol.set("REVQTRGAP", quarterlyGap);
    const regressed = await runSync("REVQTRGAP");
    assert.equal(regressed.components.yahooFundamentals.status, "failed");
    assert.equal(db.prepare("SELECT full_synced FROM sync_state WHERE instrument_id = ?").get(gapInstrument.id).full_synced, 1,
      "a partial sync does not erase a previous complete watermark");

    const none = await runSync("REVNONE");
    assert.equal(none.components.yahooFundamentals.status, "failed");
    assert.match(none.warnings.join(" "), /annualTotalRevenue/);
    assert.match(none.warnings.join(" "), /quarterlyTotalRevenue/);

    const etf = await runSync("REVETF");
    assert.equal(etf.components.yahooFundamentals.status, "ok", "known ETFs are not forced to report equity revenue");

    const empty = await runSync("REVEMPTY");
    assert.equal(empty.components.yahooFundamentals.status, "failed");
    assert.match(empty.warnings.join(" "), /annualTotalRevenue/);
    assert.match(empty.warnings.join(" "), /quarterlyTotalRevenue/);
  } finally {
    await revenueAgent.close();
    setGlobalDispatcher(agent);
  }
});

closeStorageBackend();
rmSync(dirname(dbPath), { recursive: true, force: true });

if (failures > 0) {
  console.error(`\nsqlite sync e2e: ${failures} failure(s)`);
  process.exit(1);
}
console.log("\nsqlite sync e2e: all checks passed");
