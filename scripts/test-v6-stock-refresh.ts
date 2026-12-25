import { useMockAgent } from "./offline-providers.js";
import { MockAgent } from "undici";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { config } from "../src/config.js";
import { getQuote, getIntradayBars, getOptions } from "../src/services/query.service.js";
import { localSnapshot } from "../src/quant/local-data.js";
import { saveYahooOptionsSnapshot, syncOne } from "../src/services/sync.service.js";
import { runWithInvestingRequestHandler } from "../src/providers/investing.js";
import type { YahooTask } from "../src/providers/yahoo-contracts.js";
import { execute, schedule } from "../src/services/yahoo-command.js";
import { project } from "../src/services/yahoo-project.js";
import { refreshStock } from "../src/services/yahoo-stock-refresh.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";

async function sandbox(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "stock-refresh-"));
  const old = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = join(root, "stock.db");
  const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
  applySqliteMigrations(conn);
  conn.close();
  t.after(() => {
    closeStorageBackend();
    if (old === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = old;
    rmSync(root, { recursive: true, force: true });
  });
  const db = await sqliteDatabase();
  db.exec("INSERT INTO instruments(id,symbol) VALUES(1,'AAPL')");
  return db;
}

const investing = async () => ({
  status: 200, text: JSON.stringify({ data: { investingAsset: { ticker: "AAPL", investingID: 1 } } }),
});
const rejected = { capture: async () => { throw new Error("yahoo: no cookie"); } } as any;
const quote = {
  async capture(task: YahooTask) {
    const bodyText = JSON.stringify({ quoteResponse: { result: [{ symbol: "AAPL", regularMarketPrice: 42 }] } });
    return {
      ...task, ...task.request, id: randomUUID(), body: null, status: 200, fetchedAt: new Date().toISOString(),
      bodyText, byteLength: Buffer.byteLength(bodyText), contentType: "application/json",
      digest: createHash("sha256").update(bodyText).digest("hex"), leaves: [], redactedPaths: [], error: null,
    };
  },
} as any;

function quoteRefresh(db: Awaited<ReturnType<typeof sqliteDatabase>>, transport: typeof quote, handler = investing) {
  // Limit the stock run to a single required capture so a real resume can complete offline.
  return runWithInvestingRequestHandler(handler, () => execute(
    { symbols: ["AAPL"], datasets: ["quote"], outputs: ["standard"], includeDiscovery: false },
    { transport, onPlanned(id) {
      db.prepare("INSERT INTO yahoo_stock_refresh(run_id,symbol,instrument_id,full_sync) VALUES(?,'AAPL',1,1)").run(id);
    } },
  ));
}

test("Investing alone cannot mark a failed full stock refresh successful", async (t) => {
  const db = await sandbox(t);
  const failed = await runWithInvestingRequestHandler(investing,
    () => refreshStock("AAPL", "full", undefined, { transport: rejected }));
  assert.equal(failed.status, "failed");
  assert.equal(failed.parts.find(p => p.id === "investing")?.status, "success");
  const state = db.prepare("SELECT * FROM sync_state WHERE instrument_id=1").get();
  assert.equal(state.full_synced, 0);
  assert.equal(state.last_full_sync_at, null);
  assert.equal(state.last_incremental_at, null);
  assert.equal(state.last_quote_at, null);
  assert.ok(state.error_count > 0 && state.last_error);
});

test("resumed full sync promotes cached Investing success exactly once after Yahoo recovers", async (t) => {
  const db = await sandbox(t);
  const state = () => db.prepare("SELECT * FROM sync_state WHERE instrument_id=1").get();
  db.exec("INSERT INTO sync_state(instrument_id,full_synced,last_full_sync_at) VALUES(1,1,'2001-01-01 00:00:00')");
  const first = await quoteRefresh(db, rejected);
  assert.equal(first.exitCode, 1);
  assert.equal(state().last_full_sync_at, "2001-01-01 00:00:00");
  assert.equal(state().full_synced, 1);
  assert.ok(state().error_count > 0);
  const resume = () => runWithInvestingRequestHandler(async () => ({ status: 403, text: "offline" }),
    () => execute({ resume: first.id }, { transport: quote }));
  const recovered = await resume();
  assert.equal(recovered.exitCode, 0);
  assert.deepEqual(recovered.investing, first.investing);
  assert.ok(state().last_quote_at);
  assert.ok(state().last_full_sync_at > "2001-01-01 00:00:00");
  assert.equal(state().error_count, 0);
  assert.equal(state().last_error, null);
  db.exec("UPDATE sync_state SET last_full_sync_at='2002-01-01 00:00:00',error_count=1,last_error='later sync'");
  assert.equal((await resume()).exitCode, 0);
  assert.equal(state().last_full_sync_at, "2002-01-01 00:00:00");
  assert.equal(state().last_error, "later sync");
});

test("a failed projection blocks full success even after acquisition and Investing succeed", async (t) => {
  const db = await sandbox(t);
  db.exec(`CREATE TRIGGER reject_quote BEFORE INSERT ON sync_state WHEN NEW.last_quote_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'quote write rejected'); END`);
  const first = await quoteRefresh(db, quote);
  assert.equal(first.report?.status, "success");
  assert.equal(first.parts.find(p => p.id === "investing")?.status, "success");
  assert.equal(first.exitCode, 1);
  const state = db.prepare("SELECT * FROM sync_state WHERE instrument_id=1").get();
  assert.equal(state.full_synced, 0);
  assert.equal(state.last_full_sync_at, null);
  assert.match(state.last_error, /quote write rejected/);
  db.exec("DROP TRIGGER reject_quote");
  const recovered = await runWithInvestingRequestHandler(async () => ({ status: 403, text: "offline" }),
    () => execute({ resume: first.id }, { transport: rejected }));
  assert.equal(recovered.exitCode, 0);
  assert.equal(db.prepare("SELECT full_synced FROM sync_state WHERE instrument_id=1").get().full_synced, 1);
});

test("Investing failure keeps a projected quote but cannot publish full success", async (t) => {
  const db = await sandbox(t);
  const result = await quoteRefresh(db, quote, async () => ({ status: 403, text: "offline" }));
  assert.equal(result.status, "partial");
  assert.equal(result.exitCode, 2);
  const state = db.prepare("SELECT * FROM sync_state WHERE instrument_id=1").get();
  assert.ok(state.last_quote_at);
  assert.equal(state.full_synced, 0);
  assert.equal(state.last_full_sync_at, null);
  assert.match(state.last_error, /investingSnapshot/);
  db.exec(`CREATE TRIGGER no_replay BEFORE INSERT ON sync_state WHEN NEW.last_quote_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'already projected quote'); END`);
  const recovered = await runWithInvestingRequestHandler(investing,
    () => execute({ resume: result.id }, { transport: rejected }));
  assert.equal(recovered.exitCode, 0);
  const updated = db.prepare("SELECT * FROM sync_state WHERE instrument_id=1").get();
  assert.equal(updated.full_synced, 1);
  assert.ok(updated.last_full_sync_at);
  assert.equal(updated.error_count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_captures").get()?.n, 1);
});

test("schedule recovery and explicit replay cannot overwrite a newer option quote", async t => {
  const db = await sandbox(t);
  const open = "2026-12-24T14:30:00Z", close = "2026-12-24T18:00:00Z";
  let now = Date.parse(open);
  const calls: string[] = [];
  const transport = {
    async capture(task: YahooTask) {
      calls.push(task.dataset);
      if (task.dataset === "quote" && now === Date.parse(open)) throw Error("authentication unavailable");
      const capture = await quote.capture(task);
      const expiration = 1798156800;
      const bodyText = task.variant === "time"
        ? JSON.stringify({ finance: { marketTimes: [{ marketTime: [{ id: "us", open, close }] }] } })
        : task.dataset === "options"
          ? JSON.stringify({ optionChain: { result: [{ underlyingSymbol: "AAPL", expirationDates: [expiration],
            options: [{ expirationDate: expiration, puts: [], calls: [{ contractSymbol: "AAPL261225C00010000",
              expiration, strike: 10, lastPrice: now === Date.parse(open) ? 42 : 99 }] }] }] } })
          : capture.bodyText;
      return { ...capture, fetchedAt: new Date(now).toISOString(), bodyText, byteLength: Buffer.byteLength(bodyText),
        digest: createHash("sha256").update(bodyText).digest("hex") };
    },
  };
  const manifest = { symbols: ["AAPL"], datasets: ["quote", "options"], regions: ["US"],
    includeDiscovery: false, outputs: ["standard"] };
  const options = { transport, now: () => now, maxRequests: 8 };
  const price = () => db.prepare("SELECT last_price FROM options").get()?.last_price;
  const first = await schedule(manifest, options);
  assert.equal(first.exitCode, 1);
  assert.equal(price(), "42");
  const { run_id } = db.prepare("SELECT run_id FROM yahoo_captures WHERE dataset='options'").get();
  now += 1000;
  assert.equal((await execute({ symbols: ["AAPL"], datasets: ["options"], outputs: ["standard"],
    includeDiscovery: false }, options)).exitCode, 0);
  assert.equal(price(), "99");
  calls.length = 0;
  const resumed = await schedule(manifest, options);
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.exitCode, 0);
  assert.deepEqual(calls, ["quote"]);
  assert.equal(price(), "99");
  assert.equal((await project(db, run_id, "symbol:AAPL")).status, "complete");
  assert.equal(price(), "99");
});

function response(data: unknown, fetchedAt: string) {
  return { async capture(task: YahooTask) {
    const bodyText = JSON.stringify(data);
    return { ...await quote.capture(task), bodyText, fetchedAt, byteLength: Buffer.byteLength(bodyText),
      digest: createHash("sha256").update(bodyText).digest("hex") };
  } };
}

const standard = (dataset: string) => ({
  symbols: ["AAPL"], datasets: [dataset], outputs: ["standard"] as const, includeDiscovery: false,
});
const firstTime = "2024-01-03T12:00:00.000Z";
const laterTime = "2024-01-04T12:00:00.000Z";
const priceQuote = (price: number, time: string) => response({ quoteResponse: { result: [{
  symbol: "AAPL", longName: "Yahoo Apple", fullExchangeName: "Nasdaq", regularMarketPrice: price, currency: "USD",
}] } }, time);

test("quote-only projection exposes the latest archived price and observation without inventing a bar", async t => {
  const db = await sandbox(t);
  const older = await execute(standard("quote"), { transport: priceQuote(42, firstTime) });
  assert.equal((await execute(standard("quote"), { transport: priceQuote(99, laterTime) })).exitCode, 0);
  await project(db, older.id, "symbol:AAPL");
  const result = await getQuote("AAPL");
  assert.equal(result?.price, 99);
  assert.equal(result?.quote.observedAt, laterTime);
  assert.equal(result?.quote.source, "yahoo");
  assert.equal(result?.latestBar, null);
});

test("repairing an older failed daily write cannot roll back a later close", async t => {
  const db = await sandbox(t);
  const run = (price: number, time: string) => execute(standard("chart"), {
    now: () => Date.parse(time), stockChart: { from: "2024-01-01" },
    transport: response({ chart: { result: [{ meta: { symbol: "AAPL", currency: time === firstTime ? "EUR" : "USD", dataGranularity: "1d" },
      timestamp: [1704205800], indicators: { quote: [{ close: [price] }] } }] } }, time),
  });
  db.exec("CREATE TRIGGER reject_bar BEFORE INSERT ON daily_bars BEGIN SELECT RAISE(ABORT,'disk'); END");
  const first = await run(42, firstTime);
  assert.equal(first.exitCode, 1);
  db.exec("DROP TRIGGER reject_bar");
  assert.equal((await run(99, laterTime)).exitCode, 0);
  assert.equal((await execute({ resume: first.id }, { transport: rejected })).exitCode, 0);
  assert.equal((await getQuote("AAPL"))?.latestBar.close, "99");
  assert.equal((await getQuote("AAPL"))?.currency, "USD");
});

test("projected intraday bars work with bounded reads and local Quant sessions", async t => {
  const db = await sandbox(t);
  db.exec("UPDATE instruments SET exchange='NMS',currency='USD'");
  const time = Date.parse(laterTime);
  await execute(standard("chart"), {
    now: () => time, stockChart: { from: "2024-01-01", intraday: "5m" },
    transport: { async capture(task: YahooTask) {
      return response({ chart: { result: [{ meta: { symbol: "AAPL", currency: "USD", dataGranularity: task.request.query!.interval },
        timestamp: [1704205800], indicators: { quote: [{ open: [41], high: [43], low: [40], close: [42], volume: [300] }] } }] } },
        laterTime).capture(task);
    } },
  });
  assert.equal(db.prepare("SELECT count(*) n FROM intraday_bars").get().n, 1);
  const bars = await getIntradayBars("AAPL", "5m", "2024-01-02", "2024-01-02");
  assert.equal(bars?.bars.length, 1);
  const snapshot = await localSnapshot({ symbol: "AAPL", timeframe: "5m", publication_delay_seconds: 0,
    calendar_version: "test", sessions: [{ date: "2024-01-02", open: "2024-01-02T14:30:00Z", close: "2024-01-02T21:00:00Z" }] });
  assert.equal(snapshot.bars[0].start_time, "2024-01-02T14:30:00.000Z");
});

test("option replacement removes disappeared contracts and respects later compact snapshots", async t => {
  const db = await sandbox(t);
  const expiration = 1798156800;
  const leg = (strike: number) => ({ contractSymbol: "AAPL261225C" + String(strike*1000).padStart(8,"0"), strike, expiration, lastPrice: 11 });
  const chain = (strikes: number[], time: string) => execute(standard("options"), {
    transport: response({ optionChain: { result: [{ underlyingSymbol: "AAPL", expirationDates: [expiration],
      options: [{ expirationDate: expiration, calls: strikes.map(leg), puts: [] }] }] } }, time),
  });
  const first = await chain([10, 12], firstTime);
  assert.equal((await chain([10], laterTime)).exitCode, 0);
  assert.equal((await project(db, first.id, "symbol:AAPL")).status, "complete");
  assert.equal((await getOptions("AAPL"))?.legs.length, 1);
  await saveYahooOptionsSnapshot(1, [{ ...leg(10), expiration: "2026-12-25", optionType: "CALL",
    lastPrice: 99, bid: 98, ask: 100, volume: 5, openInterest: 1, impliedVol: 0.1, inTheMoney: false, currency: "USD" }]);
  await project(db, first.id, "symbol:AAPL");
  assert.deepEqual((await getOptions("AAPL"))?.legs.map(row => Number(row.last_price)), [99]);
  await saveYahooOptionsSnapshot(1, []);
  await project(db, first.id, "symbol:AAPL");
  assert.deepEqual((await getOptions("AAPL"))?.legs, []);
});

test("cached primary Investing profile survives resumed Yahoo success", async t => {
  const db = await sandbox(t);
  const previous = config.primaryProvider;
  config.primaryProvider = "investing";
  t.after(() => { config.primaryProvider = previous; });
  const first = await quoteRefresh(db, rejected, async () => ({ status: 200, text: JSON.stringify({
    data: { investingAsset: { ticker: "AAPL", investingID: 1, name: "Investing Apple", exchange: "NMS" } },
  }) }));
  assert.equal(first.investing.status, "success");
  const result = await runWithInvestingRequestHandler(async () => ({ status: 403, text: "offline" }),
    () => execute({ resume: first.id }, { transport: priceQuote(42, firstTime) }));
  assert.equal(result.exitCode, 0);
  const profile = await getQuote("AAPL");
  assert.deepEqual([profile?.name, profile?.exchange, profile?.currency], ["Investing Apple", "NMS", "USD"]);
});

test("aborting pending Investing releases ownership before pause and forbids late writes", async t => {
  const db = await sandbox(t);
  const controller = new AbortController();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const result = await runWithInvestingRequestHandler(async () => {
    controller.abort();
    await pending;
    return investing();
  }, () => execute(standard("quote"), { transport: quote, signal: controller.signal, onPlanned(id) {
    db.prepare("INSERT INTO yahoo_stock_refresh(run_id,symbol,instrument_id,full_sync) VALUES(?,'AAPL',1,1)").run(id);
  } }));
  const owner = db.prepare("SELECT owner_token FROM yahoo_runs").get().owner_token;
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.status, "paused");
  assert.equal(owner, null);
  assert.equal(db.prepare("SELECT count(*) n FROM dividends_summary").get().n, 0);
  assert.equal(db.prepare("SELECT result_json FROM yahoo_stock_refresh").get().result_json, null);
  assert.equal((await runWithInvestingRequestHandler(investing,
    () => execute({ resume: result.id }, { transport: rejected }))).exitCode, 0);
});

test("compact option replacement cannot erase a more recent archived expiry", async t => {
  await sandbox(t);
  const expiration = 1798156800;
  const result = await execute(standard("options"), {
    transport: response({ optionChain: { result: [{ underlyingSymbol: "AAPL", expirationDates: [expiration],
      options: [{ expirationDate: expiration, calls: [{ contractSymbol: "AAPL261225C00010000", strike: 10,
        expiration, lastPrice: 88 }], puts: [] }] }] } }, new Date(Date.now() + 60000).toISOString()),
  });
  assert.equal(result.exitCode, 0);
  await saveYahooOptionsSnapshot(1, []);
  assert.equal((await getOptions("AAPL"))?.legs[0]?.last_price, "88");
});

test("compact HTTP sync and standard replay share prices, UTC boundaries and only the returned expiry", async t => {
  const db = await sandbox(t);
  const agent = new MockAgent();
  useMockAgent(agent);
  t.after(() => agent.close());
  const midnight = Math.floor(Date.now() / 86400000) * 86400 - 86400;
  const observed = new Date((midnight + 7200) * 1000).toISOString();
  const chart = (interval: string, price: number) => ({ chart: { result: [{
    meta: { symbol: "AAPL", dataGranularity: interval, currency: "USD" },
    timestamp: interval === "1d" ? [midnight - 86400] : [midnight - 1, midnight],
    indicators: { quote: [{ close: interval === "1d" ? [price] : [price, price + 1] }] },
  }] } });
  const near = 1798156800, far = 1799971200;
  const chain = (expirationDate: number, price: number) => ({
    expirationDate, puts: [], calls: [{ expiration: expirationDate, strike: 10, lastPrice: price,
      contractSymbol: expirationDate === near ? "AAPL261225C00010000" : "AAPL270115C00010000" }],
  });
  const options = (chains: unknown[]) => ({ optionChain: { result: [{
    underlyingSymbol: "AAPL", expirationDates: [near, far], options: chains,
  }] } });
  const from = new Date((midnight - 86400) * 1000).toISOString().slice(0, 10);
  const archived = await execute({ ...standard("chart"), from, datasets: ["chart", "options", "quote"] }, {
    now: () => Date.parse(observed),
    stockChart: { from, intraday: "5m" },
    transport: { async capture(task: YahooTask) {
      if (task.dataset === "quote") return priceQuote(11, observed).capture(task);
      return response(task.dataset === "options" ? options([chain(near, 11), chain(far, 22)])
        : chart(String(task.request.query!.interval), 11), observed).capture(task);
    } },
  });
  assert.equal(archived.exitCode, 0, JSON.stringify(archived.parts));
  agent.get("https://fc.yahoo.com").intercept({ path: "/" }).reply(200, "", { headers: { "set-cookie": "a=b" } }).persist();
  agent.get("https://query2.finance.yahoo.com").intercept({ path: "/v1/test/getcrumb" }).reply(200, "test").persist();
  const pool = agent.get("https://query1.finance.yahoo.com");
  pool.intercept({ path: /\/v8\/finance\/chart\// }).reply(({ path }) => ({
    statusCode: 200, data: chart(new URL(path, "https://example.org").searchParams.get("interval")!, 99),
  })).persist();
  pool.intercept({ path: /\/v10\/finance\/quoteSummary\// }).reply(200, {
    quoteSummary: { result: [{ price: { symbol: "AAPL", regularMarketPrice: { raw: 101 } } }] },
  }).persist();
  pool.intercept({ path: /\/ws\/fundamentals-timeseries\// }).reply(200, { timeseries: { result: [{
    annualNetIncome: [{ asOfDate: "2023-12-31", periodType: "12M", currencyCode: "USD", reportedValue: { raw: 10 } }],
  }] } }).persist();
  pool.intercept({ path: /\/v1\/finance\/search/ }).reply(200, { news: [] }).persist();
  pool.intercept({ path: /\/v7\/finance\/options\// }).reply(200, options([chain(near, 99)]));
  const compact = () => runWithInvestingRequestHandler(investing, () => syncOne("AAPL", { full: false, intraday: "5m" }));
  const synced = await compact();
  assert.equal(synced.status, "success", JSON.stringify(synced.warnings));
  assert.deepEqual([synced.bars, synced.intraday, synced.options], [1, 2, 1], JSON.stringify(synced.warnings));
  assert.equal((await project(db, archived.id, "symbol:AAPL")).status, "complete");
  const date = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
  const read = async (lo: number, hi: number) =>
    (await getIntradayBars("AAPL", "5m", date(lo), date(hi)))?.bars.map(b => Number(b.close));
  assert.deepEqual(await read(midnight - 1, midnight - 1), [99]);
  assert.deepEqual(await read(midnight, midnight), [100]);
  assert.deepEqual(await read(midnight - 1, midnight), [99, 100]);
  const prices = async () => (await getOptions("AAPL"))?.legs.map(leg => Number(leg.last_price));
  const current = await getQuote("AAPL");
  assert.deepEqual([Number(current?.latestBar.close), current?.price, await prices()], [99, 101, [99, 22]]);
  assert.equal(db.prepare("SELECT last_quote_at FROM sync_state").get().last_quote_at,
    current?.quote.observedAt.slice(0, 19).replace("T", " "));

  const later = new Date(Date.now() + 60000).toISOString();
  assert.equal((await execute(standard("quote"), { transport: priceQuote(125, later) })).exitCode, 0);
  pool.intercept({ path: /\/v7\/finance\/options\// }).reply(200, options([]));
  assert.equal((await compact()).components.options.status, "failed");
  assert.equal((await getQuote("AAPL"))?.price, 125);
  assert.deepEqual(await prices(), [99, 22]);
});
