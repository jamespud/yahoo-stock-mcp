import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { config } from "../src/config.js";
import { getQuote, getIntradayBars, getOptions } from "../src/services/query.service.js";
import { localSnapshot } from "../src/quant/local-data.js";

import { runWithInvestingRequestHandler } from "../src/providers/investing.js";
import type { YahooTask } from "../src/providers/yahoo-contracts.js";
import { execute, schedule } from "../src/services/yahoo-command.js";
import { project } from "../src/services/yahoo-project.js";
import { refreshStock } from "../src/services/yahoo-stock-refresh.js";
import type { sqliteDatabase } from "../src/storage/sqlite.js";
import { executionFixture, transport as quote } from "./yahoo-execution-fixture.js";

async function sandbox(t: TestContext) {
  const { db } = await executionFixture(t);
  db.exec("INSERT INTO instruments(id,symbol) VALUES(1,'AAPL')");
  return db;
}

const investing = async () => ({
  status: 200, text: JSON.stringify({ data: { investingAsset: { ticker: "AAPL", exchange:"NMS", marketData:{latestPrice:{value:42}}, investingID: 1 } } }),
});
const rejected = { capture: async () => { throw new Error("yahoo: no cookie"); } } as any;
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
  assert.equal(bars?.bars[0].qualityStatus, "unconfirmed");
  assert.equal(bars?.qualityGapCount, 0);
  const snapshot = await localSnapshot({ symbol: "AAPL", timeframe: "5m", publication_delay_seconds: 0,
    calendar_version: "test", sessions: [{ date: "2024-01-02", open: "2024-01-02T14:30:00Z", close: "2024-01-02T21:00:00Z" }] });
  assert.equal(snapshot.bars[0].start_time, "2024-01-02T14:30:00.000Z");
});

test("option replacement removes disappeared contracts and respects a migrated empty snapshot", async t => {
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
  assert.equal((await getOptions("AAPL", "2026-12-25"))?.legs.length, 1);
  // Existing databases can retain the watermark of a pre-upgrade empty snapshot.
  db.exec("DELETE FROM options; UPDATE instruments SET yahoo_options_snapshot_ms=1900000000000");
  await project(db, first.id, "symbol:AAPL");
  assert.deepEqual((await getOptions("AAPL", "2026-12-25"))?.legs, []);
});

test("cached primary Investing profile survives resumed Yahoo success", async t => {
  const db = await sandbox(t);
  const previous = config.primaryProvider;
  config.primaryProvider = "investing";
  t.after(() => { config.primaryProvider = previous; });
  const first = await quoteRefresh(db, rejected, async () => ({ status: 200, text: JSON.stringify({
    data: { investingAsset: { ticker: "AAPL", marketData:{latestPrice:{value:42}}, investingID: 1, name: "Investing Apple", exchange: "NMS" } },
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

test("a later HTTP response cannot replace a newer market price", async t => {
  await sandbox(t);
  for (const [price, regularMarketTime, received] of [[99, 1704229200, firstTime], [11, 1703898000, laterTime]] as const) {
    const result = await execute(standard("quote"), {transport: response({ quoteResponse: {result: [
      {symbol:"AAPL", regularMarketPrice:price, regularMarketTime}
    ]}},received)});
    assert.equal(result.exitCode, 0);
  }
  assert.equal((await getQuote("AAPL"))?.price, 99);
});

test("an older quote cannot relabel a newer chart's currency", async t => {
  await sandbox(t);
  await execute(standard("chart"), {now:()=>Date.parse(laterTime),stockChart:{from:"2024-01-01"},
    transport:response({chart:{result:[{meta:{symbol:"AAPL",currency:"USD",dataGranularity:"1d"},
      timestamp:[1704205800],indicators:{quote:[{close:[99]}]}}]}},laterTime)});
  await execute(standard("quote"), {transport:response({quoteResponse:{result:[
    {symbol:"AAPL",regularMarketPrice:42,currency:"EUR"}]}},firstTime)});
  assert.equal((await getQuote("AAPL"))?.currency, "USD");
});

test("a lightweight stock run freezes a bounded V6 plan before the first send", async t => {
  const db = await sandbox(t);
  const result = await refreshStock("AAPL", "incremental", "5m", { light: true, signal: AbortSignal.abort() });
  assert.equal(result.status, "paused");
  const tasks = db.prepare("SELECT dataset,query_json FROM yahoo_tasks WHERE run_id=?").all(result.id);
  assert.deepEqual(tasks.map(r=>r.dataset).sort(), ["chart","chart","options","quote","search","statements","summary"]);
  const keys = JSON.parse(tasks.find(r=>r.dataset==="statements")!.query_json).type.split(",");
  assert.ok(keys.includes("EQT07_12M") && keys.includes("EQT07_3M"));
});

async function receiveQuote(received: string, data: Record<string, unknown>) {
  const quoteResponse = { result: [{ symbol: "AAPL", currency: "USD", ...data }] };
  const result = await execute(standard("quote"), { transport: response({ quoteResponse }, received) });
  assert.equal(result.exitCode, 0);
  return result.id;
}

test("missing or malformed time cannot erase a known trade time and admit stale prices", async t => {
  const db = await sandbox(t);
  const first = await receiveQuote(firstTime, { regularMarketPrice: 99, regularMarketTime: 1704229200 });
  const saved = (await getQuote("AAPL"))!.quote;
  assert.equal(saved.runId, first);
  const cursor = () => db.prepare("SELECT last_quote_at FROM sync_state WHERE instrument_id=1").get().last_quote_at;
  const initial = cursor();
  for (const regularMarketTime of [undefined, null, "1703898000", 1703898000]) {
    await receiveQuote(laterTime, { regularMarketPrice: 66, regularMarketTime });
    assert.deepEqual((await getQuote("AAPL"))!.quote, saved);
    assert.equal(cursor(), initial);
  }
  await receiveQuote("2024-01-05T12:00:00.000Z", { regularMarketPrice: 11, regularMarketTime: 1703898000 });
  assert.equal((await getQuote("AAPL"))?.price, 99);
  await receiveQuote("2024-01-06T12:00:00.000Z", { regularMarketPrice: 105, regularMarketTime: 1704488400 });
  assert.equal((await getQuote("AAPL"))?.price, 105);
});

test("partial book updates preserve the trade, opposite side and their original evidence", async t => {
  const db = await sandbox(t);
  const trade = await receiveQuote(firstTime, { regularMarketPrice: 99, regularMarketTime: 1704229200 });
  const bid = await receiveQuote(laterTime, { bid: 110, regularMarketTime: 1704315600 });
  assert.equal((await getQuote("AAPL"))?.price, 99);
  const ask = await receiveQuote("2024-01-05T12:00:00.000Z", { ask: 112, regularMarketTime: 1704402000 });
  const current = (await getQuote("AAPL"))!.quote;
  assert.deepEqual([current.price, current.bid, current.ask], [99, 110, 112]);
  assert.deepEqual([current.runId, current.observedAt, current.marketTime], [trade, firstTime, 1704229200]);
  assert.equal(current.bidEvidence.runId, bid);
  assert.equal(current.askEvidence.runId, ask);
  await project(db, bid, "symbol:AAPL");
  assert.deepEqual((await getQuote("AAPL"))!.quote, current);
  await receiveQuote("2024-01-06T12:00:00.000Z", { regularMarketPrice: 111, regularMarketTime: 1704488400 });
  assert.equal((await getQuote("AAPL"))?.price, 111);
});

test("replacing a trade keeps evidence from a legacy bid and ask across replays", async t => {
  const db = await sandbox(t);
  const old = await receiveQuote(firstTime, { regularMarketPrice: 99, regularMarketTime: 1704229200, bid: 98, ask: 100 });
  db.exec("UPDATE sync_state SET yahoo_quote_json=json_remove(yahoo_quote_json,'$.bidEvidence','$.askEvidence')");
  const newer = await receiveQuote(laterTime, { regularMarketPrice: 104, regularMarketTime: 1704315600 });
  await project(db, old, "symbol:AAPL");
  const current = (await getQuote("AAPL"))!.quote;
  assert.deepEqual([current.price, current.runId, current.observedAt], [104, newer, laterTime]);
  assert.deepEqual([current.bid, current.ask], [98, 100]);
  for (const side of [current.bidEvidence, current.askEvidence]) {
    assert.equal(side.runId, old);
    assert.equal(side.observedAt, firstTime);
    assert.equal(side.marketTime, 1704229200);
  }
});

test("a current bid without a trade timestamp can fill an empty side without touching the trade", async t => {
  await sandbox(t);
  const trade = await receiveQuote(firstTime, { regularMarketPrice: 99, regularMarketTime: 1704229200 });
  const book = await receiveQuote(laterTime, { bid: 101 });
  const current = (await getQuote("AAPL"))!.quote;
  assert.deepEqual([current.price, current.runId, current.marketTime], [99, trade, 1704229200]);
  assert.equal(current.bid, 101);
  assert.equal(current.bidEvidence.runId, book);
  assert.equal(current.bidEvidence.marketTime, null);
});

test("replaying a newer trading day after a delayed old quote cannot return a price in the wrong currency", async t => {
  const db = await sandbox(t);
  const old = await receiveQuote(laterTime, { regularMarketPrice: 11, currency: "EUR", regularMarketTime: 1703898000 });
  const chart = { result: [{
    meta: { symbol: "AAPL", currency: "USD", dataGranularity: "1d" },
    timestamp: [1704205800], indicators: { quote: [{ close: [99] }] },
  }] };
  const run = await execute(standard("chart"), {
    now: () => Date.parse(firstTime), stockChart: { from: "2024-01-01" },
    transport: response({ chart }, firstTime),
  });
  assert.equal(run.exitCode, 0);
  await project(db, old, "symbol:AAPL");
  const current = await getQuote("AAPL");
  assert.deepEqual([current?.currency, current?.latestBar.close, current?.price], ["USD", "99", null]);
});

test("a rejected stock aggregate reuses the persisted provider receipt on resume", async t => {
  const db = await sandbox(t);
  db.exec(`CREATE TRIGGER reject_aggregate BEFORE UPDATE OF result_json ON yahoo_stock_refresh
    WHEN json_extract(NEW.result_json,'$.aggregate') IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'aggregate rejected'); END`);
  await assert.rejects(quoteRefresh(db, quote), /aggregate rejected/);
  const row = db.prepare("SELECT run_id,result_json FROM yahoo_stock_refresh").get();
  assert.equal(JSON.parse(row.result_json).status, "success");
  assert.equal(db.prepare("SELECT full_synced FROM sync_state").get().full_synced, 0);
  db.exec("DROP TRIGGER reject_aggregate");
  const result = await runWithInvestingRequestHandler(async () => ({status:403,text:"must not retry"}),
    () => execute({resume: row.run_id}, {transport: rejected}));
  assert.equal(result.exitCode, 0);
  assert.equal(db.prepare("SELECT full_synced FROM sync_state").get().full_synced, 1);
});

test("default option reads hide expired legs and dates but keep today's contracts and explicit history", async t => {
  const db = await sandbox(t);
  const insert = db.prepare(`INSERT INTO options(instrument_id,contract_symbol,expiration,option_type,strike)
    VALUES(1,?,?,'CALL','100')`);
  const today = new Date().toISOString().slice(0, 10);
  insert.run("OLD", "2000-01-21");
  const expiredOnly = await getOptions("AAPL");
  assert.deepEqual(expiredOnly?.legs, []);
  assert.deepEqual(expiredOnly?.expirations, []);
  insert.run("TODAY", today);
  insert.run("LATER", "2099-12-18");
  const current = await getOptions("AAPL");
  assert.deepEqual(current?.legs.map(row => row.contract_symbol), ["TODAY", "LATER"]);
  assert.deepEqual(current?.expirations.map(date => date.toISOString().slice(0, 10)), [today, "2099-12-18"]);
  const historical = await getOptions("AAPL", "2000-01-21");
  assert.deepEqual(historical?.legs.map(row => row.contract_symbol), ["OLD"]);
  assert.deepEqual((await getOptions("AAPL", "2099-12-18"))?.legs.map(row => row.contract_symbol), ["LATER"]);
});
