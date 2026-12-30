/** Native V6 HTTP -> archive -> projection -> public SQLite reads. No live traffic. */
import { useMockAgent } from "./offline-providers.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { MockAgent } from "undici";
import { openDatabase } from "../src/storage/database.js";

const fixture = (name: string) =>
  JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures", name + ".json"), "utf8"));
const yahoo = fixture("yahoo-sync"),
  investing = fixture("investing-sync");
const child = process.argv.includes("--reopen");
const root = child ? undefined : mkdtempSync(resolve(tmpdir(), "sync-v6-"));
if (root) process.env.YAHOO_STOCK_MCP_SQLITE_PATH = resolve(root, "market.db");
process.env.YAHOO_STOCK_MCP_PRIMARY_PROVIDER = "yahoo";
process.env.YAHOO_STOCK_MCP_BARS_START_DATE = "2026-01-01";
process.env.YAHOO_STOCK_MCP_NEWS_COUNT = "1";
const { config } = await import("../src/config.js");
const { applySqliteMigrations } = await import("../src/storage/migrations.js");
const { runWithInvestingRequestHandler } = await import("../src/providers/investing.js");
const { closeStorageBackend, sqliteDatabase } = await import("../src/storage/sqlite.js");
const { syncSectors, saveFinancials } = await import("../src/services/sync.service.js");
const { refreshStock } = await import("../src/services/yahoo-stock-refresh.js");
const { execute } = await import("../src/services/yahoo-command.js");
const { getFinancials, getIntradayBars, getOptions, getQuote } = await import("../src/services/query.service.js");
const path = process.env.YAHOO_STOCK_MCP_SQLITE_PATH!;
if (!child) {
  const conn = openDatabase(path);
  applySqliteMigrations(conn);
  conn.close();
}
const db = await sqliteDatabase();
const agent = new MockAgent();
useMockAgent(agent);
const requests: URL[] = [];
const sectorEtfs = ["XLB", "XLC", "XLE", "XLF", "XLI", "XLK", "XLP", "XLRE", "XLU", "XLV", "XLY", "SPY"];
let bad = "";
let clock = Date.parse("2026-12-24T00:27:44Z");
const session = Date.parse("2026-12-23T14:30:00Z") / 1000;
const handler = async (_method: string, _url: string, _headers: Record<string, string>, body?: string) => {
  if (bad === "investing") return { status: 403, text: "blocked" };
  const query = String(body);
  const data = query.includes("investingID")
    ? investing.id
    : query.includes("idType: ALIAS")
      ? investing.identity
      : query.includes("investingAsset(id:")
        ? investing.snapshot
        : null;
  assert.ok(data, query);
  return { status: 200, text: JSON.stringify(data) };
};
function payload(url: URL) {
  const query = url.searchParams;
  const symbol = decodeURIComponent(url.pathname.split("/").pop()!);
  if (url.pathname.endsWith("/quote"))
    return {
      quoteResponse: {
        result: [
          {
            symbol: query.get("symbols"),
            regularMarketPrice: 103.125,
            currency: "USD",
            quoteType: "EQUITY",
          },
        ],
      },
    };
  if (url.pathname.includes("/chart/")) {
    const interval = query.get("interval");
    const day = interval === "1d";
    const row = structuredClone(yahoo.chart.chart.result[0]);
    row.meta = { symbol: bad === "foreign" ? "OTHER" : symbol, dataGranularity: interval, currency: "USD" };
    if (day && sectorEtfs.includes(symbol))
      row.timestamp = [3, 2, 1].map((days) => Math.floor(Date.now() / 86400000 - days) * 86400);
    if (!day) {
      row.timestamp = [session, session + 60, clock / 1000];
      row.indicators = {
        quote: [{ close: bad === "intraday" ? [100, "101", 999] : [100, 101, 999], volume: [50, 60, 0] }],
      };
    } else if (bad === "short") row.indicators.quote[0].close.pop();
    else if (bad === "range") row.indicators.quote[0].close[0] = 999;
    else if (bad === "open") {
      const start = clock / 1000 - 60;
      row.meta.currentTradingPeriod = { regular: { start, end: start + 3600 } };
      row.timestamp = [start];
      row.indicators = { quote: [{ close: [999] }] };
    }
    return { chart: { result: [row] } };
  }
  if (url.pathname.includes("quoteSummary")) {
    const body = structuredClone(yahoo.quoteSummary);
    const modules = body.quoteSummary.result[0];
    modules.price.symbol = modules.quoteType.symbol = symbol;
    if (bad === "holdings") modules.topHoldings.holdings = [];
    return body;
  }
  if (url.pathname.includes("timeseries")) {
    const keys = query.get("type")!.split(",");
    const series = structuredClone(yahoo.fundamentals.timeseries.result[0]);
    if (bad === "revenue") delete series.annualTotalRevenue;
    series.EQT07_3M = [
      { asOfDate: "2025-12-31", periodType: "3M", currencyCode: "USD", restatedValue: { raw: 250000 } },
    ];
    return {
      timeseries: {
        result: keys.map((type) => ({ meta: { symbol: [symbol], type: [type] }, [type]: series[type] ?? [] })),
      },
    };
  }
  if (url.pathname.includes("/options/")) {
    const body = structuredClone(yahoo.options);
    const chain = body.optionChain.result[0];
    chain.underlyingSymbol = symbol;
    chain.expirationDates.push(1799971200);
    for (const leg of [...chain.options[0].calls, ...chain.options[0].puts])
      leg.expiration = chain.options[0].expirationDate;
    if (bad === "option") chain.options[0].puts[0].lastPrice = "broken";
    return body;
  }
  if (url.pathname.endsWith("/search") && bad === "news") return { news: [{title: "No identity"}] };
  if (url.pathname.endsWith("/search")) return { news: [...yahoo.news.news, { uuid: "extra", title: "excess" }] };
  throw new Error("unexpected Yahoo request " + url.pathname);
}
agent
  .get("https://fc.yahoo.com")
  .intercept({ path: "/" })
  .reply(200, "", { headers: { "set-cookie": "A=1; Path=/" } })
  .persist();
agent
  .get("https://query2.finance.yahoo.com")
  .intercept({ path: "/v1/test/getcrumb" })
  .reply(200, "test")
  .persist();
agent
  .get("https://query1.finance.yahoo.com")
  .intercept({ path: /.*/ })
  .reply(({ path }) => {
    const url = new URL(path, "https://query1.finance.yahoo.com");
    requests.push(url);
    return {
      statusCode: 200,
      data: JSON.stringify(payload(url)),
      responseOptions: { headers: { "content-type": "application/json" } },
    };
  })
  .persist();

const count = (table: string) => db.prepare("SELECT count(*) n FROM " + table).get().n;
const run = (full = true) =>
  runWithInvestingRequestHandler(handler, () =>
    refreshStock("FIX", full ? "full" : "incremental", "1m", { light: true, now: () => clock }),
  );
const state = () => db.prepare("SELECT * FROM sync_state WHERE instrument_id=1").get();
try {
  const result = await run(!child);
  assert.equal(result.exitCode, 0, JSON.stringify(result.parts));
  assert.equal(result.requestsUsed, 9);
  assert.equal(requests.length, 7);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_capture_refs WHERE run_id=?").get(result.id).n, 7);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_projection_receipts WHERE run_id=?").get(result.id).n, 6);
  assert.equal(state().full_synced, 1);
  assert.equal(count("daily_bars"), 3);
  assert.equal(count("intraday_bars"), 2);
  assert.equal(count("instrument_news"), 1);
  assert.equal(count("options"), 2);
  assert.equal((await getQuote("FIX"))?.price, 103.125);
  assert.equal((await getQuote("FIX"))?.name, "Fixture Corp");
  assert.equal(db.prepare("SELECT sector FROM instruments WHERE symbol='FIX'").get().sector, "Technology");
  assert.equal(Number(db.prepare("SELECT adj_close FROM daily_bars ORDER BY trade_date").get().adj_close), 101);
  const intraday = requests.find((r) => r.searchParams.get("interval") === "1m")!;
  assert.equal(Number(intraday.searchParams.get("period2")), clock / 1000);
  assert.equal(Number(intraday.searchParams.get("period1")), Date.UTC(2026, 11, 17) / 1000);
  assert.deepEqual(
    (await getIntradayBars("FIX", "1m", "2026-12-23", "2026-12-23"))?.bars.map((r) => Number(r.close)),
    [100, 101],
  );
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM financial_statements WHERE source='yahoo' AND yahoo_version_id IS NULL")
      .get().n,
    0,
  );
  const income = await getFinancials("FIX", "INCOME", "QUARTERLY");
  const quarter = income!.periods.find((r) => new Date(r.periodEnd).toISOString().startsWith("2025-12-31"));
  assert.equal(Number(quarter.fields["Total Revenue"]), 250000);
  assert.equal(quarter.fieldValueBases["Total Revenue"], "restated");
  assert.ok(quarter.fieldEvidence["Total Revenue"].captureId);
  if (child) {
    assert.ok(state().last_incremental_at);
  } else {
    const before = requests.length;
    assert.equal((await execute({ resume: result.id })).exitCode, 0);
    assert.equal(requests.length, before);
    const again = spawnSync(process.execPath, ["--import", "tsx", import.meta.filename, "--reopen"], {
      encoding: "utf8",
    });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    const tables = [
      "instruments",
      "daily_bars",
      "intraday_bars",
      "options",
      "instrument_news",
      "ratios",
      "financial_statements",
      "holders",
      "dividends",
    ];
    const counts = tables.map(count);
    assert.equal((await run()).exitCode, 0);
    assert.deepEqual(tables.map(count), counts);
    for (const table of ["ratios", "holders"]) {
      assert.ok(db.prepare("SELECT count(*) n FROM " + table + " WHERE source='investing'").get().n > 0);
    }
    const div = db.prepare("SELECT amount,pay_date FROM dividends WHERE source='investing'").get();
    assert.equal(div.amount, "0.375000");
    assert.equal(div.pay_date, "2026-01-05");
    assert.equal(db.prepare("SELECT count(*) n FROM financial_statements WHERE source='investing'").get().n,0);
    const archived = JSON.parse(db.prepare("SELECT normalized_json FROM provider_snapshots WHERE dataset='snapshot' ORDER BY id DESC LIMIT 1").get().normalized_json);
    assert.ok(archived.financials.some((r:any)=>r.value >= 1e12 && r.currency === "UNKNOWN"));
    const eps = db.prepare("SELECT eps_actual FROM earnings WHERE source='investing' LIMIT 1").get();
    if (eps?.eps_actual) assert.equal(eps.eps_actual, "5.5000");
    const raw = {
      statementType: "INCOME",
      periodType: "ANNUAL",
      periodEnd: "2025-12-31",
      fieldName: "Total Revenue",
      value: 1,
      currency: "EUR",
      source: "yahoo",
      valueBasis: "reported",
    } as const;
    await assert.rejects(saveFinancials(1, [raw]), /V6 evidence/);
    const saved = db
      .prepare(
        "SELECT value,currency,yahoo_version_id FROM financial_statements WHERE field_name=? AND period_type='ANNUAL' AND source='yahoo'",
      )
      .get(raw.fieldName);
    assert.ok(saved.yahoo_version_id);
    await saveFinancials(1, [{ ...raw, source: "investing" }], "yahoo");
    assert.deepEqual(
      db
        .prepare(
          "SELECT value,currency,yahoo_version_id FROM financial_statements WHERE field_name=? AND period_type='ANNUAL' AND source='yahoo'",
        )
        .get(raw.fieldName),
      saved,
    );
    for (bad of ["foreign", "short", "range", "open", "intraday", "option", "revenue", "news", "investing"]) {
      clock += 1000;
      const options = (await getOptions("FIX"))?.legs;
      const failed = await run();
      assert.notEqual(failed.exitCode, 0, bad + " " + JSON.stringify(failed.parts));
      if (bad === "investing") assert.equal(failed.status, "partial");
      if (bad === "revenue") assert.match(JSON.stringify(failed.parts), /missing revenue/);
      if (bad === "option") assert.deepEqual((await getOptions("FIX"))?.legs, options);
      assert.equal(count("instrument_news"), 1);
      assert.equal(count("daily_bars"), 3);
      assert.equal(count("intraday_bars"), 2);
      assert.equal(state().full_synced, 1);
      assert.ok(state().error_count > 0);
    }
    bad = "";
    assert.equal((await run()).exitCode, 0);
    assert.equal(state().error_count, 0);
    assert.equal(count("sectors"), 0);
    const sector = await syncSectors({ members: false });
    assert.deepEqual(sector.sectors.map((s) => s.sector_code), sectorEtfs);
    assert.equal(sector.status, "success", JSON.stringify(sector));
    assert.ok(sector.sectors.every((s) => s.bars === 3));
    assert.equal(count("sector_members"), 0);
    const linked = db.prepare(`SELECT s.sector_code, s.is_benchmark FROM sectors s
      JOIN instruments i ON i.id=s.instrument_id AND i.symbol=s.etf_symbol
      WHERE s.sector_code=s.etf_symbol ORDER BY s.is_benchmark, s.sector_code`).all();
    assert.deepEqual(linked.map((s: any) => s.sector_code), sectorEtfs);
    assert.deepEqual(linked.filter((s: any) => s.is_benchmark).map((s: any) => s.sector_code), ["SPY"]);

    db.exec("DELETE FROM sectors WHERE sector_code!='XLE'; UPDATE sectors SET name='Custom Energy'");
    const members = await syncSectors();
    assert.equal(members.status, "success", JSON.stringify(members));
    assert.deepEqual(members.sectors.map((s) => s.name), ["Custom Energy"]);
    assert.equal(count("sectors"), 1);
    assert.equal(members.sectors[0].members, 3);
    const rows = db.prepare("SELECT symbol,name,weight FROM sector_members ORDER BY weight DESC").all();
    assert.deepEqual(
      rows.map((r: any) => r.symbol),
      ["AAA", "BBB", "CCC"],
    );
    assert.equal(rows[0].name, "Alpha Corp");
    assert.equal(rows[0].weight, "0.198597");
    bad = "holdings";
    assert.notEqual((await syncSectors()).status, "success");
    assert.deepEqual(db.prepare("SELECT symbol,name,weight FROM sector_members ORDER BY weight DESC").all(), rows);
    assert.equal(config.newsCount, 1);
  }
  console.log("SQLite V6 stock and sector integration passed");
} finally {
  closeStorageBackend();
  await agent.close();
  if (root) rmSync(root, { recursive: true, force: true });
}
