import { getBars } from "../src/services/query.service.js";
import { getIndicators } from "../src/services/indicator.service.js";
import { archiveSnapshot } from "../src/storage/provider-snapshots.js";
import { decimalDifference } from "../src/storage/values.js";
import { checkDailyQuote } from "../src/providers/investing-daily.js";
import { useMockAgent } from "./offline-providers.js";
import assert from "node:assert/strict";
import test from "node:test";
import { MockAgent } from "undici";
import { executionFixture } from "./yahoo-execution-fixture.js";
import { syncProvider, readProvider, compareProviders } from "../src/services/provider-data.js";
import { runWithInvestingRequestHandler } from "../src/providers/investing.js";
import { recordVersion } from "../src/services/yahoo-quality.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";

const snapshot = { symbol: "FIX", dataset: "snapshot" };
function collect(asset: object, id = 77) {
  return runWithInvestingRequestHandler(
    async (_method, _url, _headers, body) => {
      const q = JSON.parse(body!).query;
      const identity = { ticker: "FIX", exchange: "NYSE" };
      if (q.includes("idType: INVESTING")) {
        assert.equal(q.match(/reportsNum: 20/g)?.length, 6);
        assert.match(q, /dividends\(limit: 40\)/);
        assert.match(q, /yearsBack: 10, yearsForward: 5/);
      }
      const investingAsset = q.includes("idType: INVESTING")
        ? { ...identity, ...asset }
        : { ...identity, investingID: id };
      return { status: 200, text: JSON.stringify({ data: { investingAsset } }) };
    },
    () => syncProvider(snapshot),
  );
}
const report = (key: string, value: number) => ({
  reports: [{ period_end_date: "2025-12-27", indicators: { [key]: { value } } }],
});

test("0035 preserves ambiguous pre-upgrade earnings without assigning a fiscal period", () => {
  const conn = openDatabase(":memory:");
  try {
    applySqliteMigrations(
      conn,
      loadSqliteMigrations().filter((m) => m.version < "0035"),
    );
    conn.db.exec(
      "INSERT INTO earnings (instrument_id,report_year,report_month,eps_actual) VALUES (1,2025,12,'4.00')",
    );
    applySqliteMigrations(conn);
    assert.deepEqual(
      { ...conn.db.prepare("SELECT period_type,eps_actual FROM earnings").get() },
      { period_type: "UNKNOWN", eps_actual: "4.00" },
    );
  } finally {
    conn.close();
  }
});

test("standalone Investing validates identity, archives both statement frequencies and separates December EPS", async (t) => {
  const { db } = await executionFixture(t);
  assert.equal((await collect({})).status, "failed");
  assert.equal((await collect({ ticker: "OTHER", marketData: { latestPrice: { value: 2 } } })).status, "failed");
  assert.equal(db.prepare("SELECT count(*) n FROM instruments").get().n, 0);
  const asset = {
    financials: {
      incomeStatement: report("total_revenues_standard", 5),
      balanceSheetQ: report("total_assets", 3),
      cashFlowQ: report("cash_from_operations", 2),
    },
    earnings2: {
      annualForecast: { periods: [{ report_year: 2025, eps_actual: 8 }] },
      futureQuarterlyForecast: { periods: [{ report_year: 2025, report_month: 12, eps_forecast: 2 }] },
    },
    dividends: { dividends: { data: [{ div_date: "2025-11-01", div_amount: 4, split_adj_div_amount: 2 }] } },
  };
  const first = await collect(asset);
  assert.equal(first.status, "success");
  assert.equal((await collect(asset, 78)).status, "failed");
  assert.equal((await collect(asset)).status, "success");
  assert.equal(db.prepare("SELECT count(*) n FROM earnings").get().n, 2);
  assert.equal(
    db.prepare("SELECT eps_actual FROM earnings WHERE period_type='ANNUAL'").get().eps_actual,
    "8.0000",
  );
  assert.equal(
    db.prepare("SELECT eps_forecast FROM earnings WHERE period_type='QUARTERLY'").get().eps_forecast,
    "2.0000",
  );
  assert.equal(
    db.prepare("SELECT report_month FROM earnings WHERE period_type='ANNUAL'").get().report_month,
    null,
  );
  assert.equal(db.prepare("SELECT count(*) n FROM financial_statements").get().n, 0);
  const fields = await readProvider({ ...snapshot, view: "financials" });
  assert.equal(fields.rows.filter((x: any) => x.periodType === "QUARTERLY").length, 2);
  assert.ok(fields.rows.every((x: any) => x.currency === "UNKNOWN"));
  const history = await readProvider({ ...snapshot, view: "history", limit: 1 });
  assert.equal(history.nextOffset, 1);
  const page = await readProvider({ ...snapshot, snapshotId: first.snapshotId, view: "dividends" });
  assert.equal(page.rows[0].splitAdjustedAmount, 2);
  const raw = await readProvider({ ...snapshot, snapshotId: first.snapshotId, view: "raw" });
  assert.deepEqual(JSON.parse(raw.text)[2].data.investingAsset.financials, asset.financials);
  await assert.rejects(readProvider({ ...snapshot, symbol: "OTHER", snapshotId: first.snapshotId }));
});

test("comparison consults trusted Yahoo projections independently of the merged winner", async (t) => {
  const { db } = await executionFixture(t);
  await collect({ financials: { incomeStatement: report("total_revenues_standard", 5) } });
  const key = "FIX|INCOME|ANNUAL|2025-12-31|Total Revenue|reported|USD";
  recordVersion(db, { entityKey: key, projection: true, observedAt: 1, availableAt: 1, value: "4900000" });
  const args = { symbol: "FIX", period: "ANNUAL", metric: "revenue" };
  const strict = await compareProviders(args);
  assert.equal(strict.total, 2);
  const aligned = await compareProviders({ ...args, alignment: "monthEnd", prefer: "investing" });
  assert.equal(aligned.total, 1);
  assert.equal(aligned.rows[0].status, "incompatible");
  assert.equal(aligned.rows[0].selected, null);
  assert.equal(aligned.rows[0].difference, null);
  // A future feed with an explicit reporting currency may compare exact decimal tokens.
  const normalized = JSON.parse(
    db.prepare("SELECT normalized_json FROM provider_snapshots").get().normalized_json,
  );
  normalized.financials[0].currency = "USD";
  const saved = () =>
    archiveSnapshot(
      db,
      "investing",
      "snapshot",
      "FIX",
      { symbol: "FIX", currencyPolicy: "reported-only" },
      "[]",
      normalized,
    );
  const verified = await compareProviders({
    ...args,
    alignment: "monthEnd",
    prefer: "investing",
    snapshotId: saved(),
  });
  assert.equal(verified.rows[0].difference, "100000");
  assert.equal(verified.rows[0].selected?.value, 5000000);
  db.prepare("UPDATE yahoo_versions SET value_text=?").run("5000000.0000000001");
  recordVersion(db, {
    entityKey: key.replace("12-31", "12-29"),
    projection: true,
    observedAt: 2,
    availableAt: null,
    value: "1",
  });
  const precision = await compareProviders({ ...args, alignment: "monthEnd" });
  assert.equal(precision.rows[0].aligned, true);
  assert.equal(precision.rows[0].difference, "-0.0000000001");
  assert.equal(precision.rows[1].status, "untrustedYahoo");
  normalized.financials.push({ ...normalized.financials[0], value: 99e6 });
  const disputed = await compareProviders({ ...args, prefer: "investing", snapshotId: saved() });
  assert.equal(disputed.rows.at(-1).status, "untrustedInvesting");
  assert.equal(disputed.rows.at(-1).selected, null);
  assert.equal(disputed.rows.at(-1).investing.value, null);
  db.prepare("UPDATE yahoo_versions SET flags_json='[\"conflict\"]'").run();
  const conflict = await compareProviders({ ...args, alignment: "monthEnd" });
  assert.equal(conflict.rows[0].status, "untrustedYahoo");
  assert.equal(conflict.rows[0].yahoo, null);
});

test("fixed Yahoo feeds validate scope and pagination before archiving", async (t) => {
  const { db } = await executionFixture(t);
  const agent = new MockAgent();
  useMockAgent(agent);
  t.after(() => agent.close());
  await assert.rejects(syncProvider({ dataset: "splits", from: "2026-01-01", to: "2025-01-01" }));
  await assert.rejects(syncProvider({ dataset: "news", symbol: "FIX", offset: 1 }));
  const ratings = agent.get("https://query1.finance.yahoo.com");
  for (const ticker of ["OTHER", "FIX"])
    ratings.intercept({ path: /^\/v2\/ratings\// }).reply(200, { items: [{ ticker, analyst: "A" }], total: 2 });
  const args = { dataset: "ratings", symbol: "FIX" };
  await assert.rejects(syncProvider(args), /Invalid Yahoo ratings/);
  assert.equal((await syncProvider(args)).nextOffset, 1);
  assert.equal((await readProvider(args)).rows[0].ticker, "FIX");
  const feed = agent.get("https://nexus-finance-prod.media.yahoo.com");
  feed.intercept({ path: "/", method: "POST" }).reply(200, {
    data: {
      financeTickerList: {
        mlRecsStream: {
          edges: [{ node: { asset: { uuid: "abc" } } }],
          pageInfo: { hasNextPage: true, endCursor: "previous" },
        },
      },
    },
  });
  await assert.rejects(syncProvider({ dataset: "pressrelease", symbol: "FIX", cursor: "previous" }), /stalled/);
  assert.equal(db.prepare("SELECT count(*) n FROM provider_snapshots").get().n, 1);
});

test("legacy calendar pages filter before slicing and preserve raw evidence", async (t) => {
  const { db } = await executionFixture(t);
  const request = { from: "2026-01-01", to: "2026-01-03" };
  const rows = ["2025-12-31", "2026-01-01", "2026-01-02", "2026-01-03"].map((startdatetime) => ({
    startdatetime,
  }));
  const raw = JSON.stringify(rows);
  const snapshotId = archiveSnapshot(db, "yahoo", "splits", "GLOBAL", request, raw, rows);
  const args = { dataset: "splits", snapshotId };
  const result = await readProvider({ ...args, offset: 1, limit: 1 });
  assert.equal(result.total, 2);
  assert.equal(result.rows[0].startdatetime.slice(0, 10), "2026-01-02");
  assert.equal((await readProvider({ ...args, view: "raw" })).text, raw);
});

test("Investing GraphQL quotes isolate identities, retain revisions and page by source time", async (t) => {
  const { db } = await executionFixture(t);
  const input = { dataset: "quote", symbol: "FIX" };
  let calls = 0;
  function capture(value: number, date: string, ticker = "FIX", investingID = "77", exchange: string | null = "NYSE") {
    return runWithInvestingRequestHandler(
      async (_method, _url, _headers, body) => {
        calls++;
        const q = JSON.parse(body!).query;
        assert.match(q, /latestPrice \{ value date \}/);
        assert.doesNotMatch(q, /reportsNum/);
        const investingAsset = { ticker, investingID, exchange, marketData: { latestPrice: { value, date } } };
        return { status: 200, text: JSON.stringify({ data: { investingAsset } }) };
      },
      () => syncProvider(input),
    );
  }
  const at = "2026-01-01T15:30:00Z";
  await assert.rejects(syncProvider({ ...input, offset: 0 }), /pagination/);
  await assert.rejects(syncProvider({ ...input, from: "2026-01-01" }), /Date ranges/);
  await assert.rejects(capture(10, at, "OTHER"), /different ticker/);
  await assert.rejects(capture(10, "2026-02-30T12:00:00Z"), /timestamped/);
  const first = await capture(10, at);
  assert.equal(calls, 3);
  await assert.rejects(capture(10, at, "FIX", "77", null), /exchange/i);
  db.exec("INSERT INTO instruments(symbol,exchange) VALUES ('FIX','LSE')");
  await assert.rejects(capture(10, at), /exchange/i);
  db.exec("DELETE FROM instruments WHERE symbol='FIX'");
  await capture(11, "2026-01-01T16:30:00+01:00");
  await capture(12, "2026-01-02T15:30:00Z");
  const prices = { ...input, view: "prices" };
  const latest = await readProvider({ ...prices, limit: 1 });
  assert.equal(latest.rows[0].latestPrice, 12);
  assert.equal(latest.nextOffset, 1);
  assert.equal((await readProvider({ ...prices, offset: 1 })).rows[0].latestPrice, 11);
  assert.equal((await readProvider({ ...prices, snapshotId: first.snapshotId })).rows[0].latestPrice, 10);
  assert.equal((await readProvider({ ...input, view: "history" })).rows.length, 3);
  assert.equal(JSON.parse((await readProvider({ ...input, view: "raw" })).text).length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM instruments").get().n, 0);
  await capture(20, at, "FIX", "88");
  assert.equal((await readProvider(prices)).rows.length, 1);
  await collect({ marketData: { latestPrice: { value: 10, date: at } } });
  await assert.rejects(capture(21, at, "FIX", "88"), /identities changed/);
});

test("Investing daily tables preserve source precision, revisions and identity boundaries", async (t) => {
  const { db } = await executionFixture(t);
  const base = { dataset: "daily", symbol: "FIX" };
  const url = "https://www.investing.com/etfs/fix-historical-data";
  const header =
    "# Fixture (FIX)\nDaily\n01/01/2026 - 01/31/2026\nDate | Close | Adj. Close | Open | High | Low | Vol. | Change %\n";
  const line = "Jan 05, 2026 | 12 | 11 | 10 | 13 | 9 | 1.23M | +1%";
  const text =
    header + line + "\nJan 02, 2026 | 0.2 Dividend |||||||\nJan 02, 2026 | 11 | 10 | 11 | 12 | 9 | - | 0%";
  const capture = (text: string, source = url, exchange: string | null = "NYSE") =>
    runWithInvestingRequestHandler(
      async () => {
        const investingAsset = {
          ticker: "FIX",
          investingID: "77",
          exchange,
          marketData: { latestPrice: { value: 12, date: "2026-01-05T21:00:00Z" } },
        };
        return { status: 200, text: JSON.stringify({ data: { investingAsset } }) };
      },
      () => syncProvider({ ...base, page: { url: source, text } }),
    );
  await assert.rejects(syncProvider(base), /requires page/);
  await assert.rejects(capture(text, url, null), /exchange/i);
  await assert.rejects(capture(text, "https://example.org/"));
  for (const invalid of [
    text.replace("(FIX)", "(BAD)"),
    text.replace("Daily", "Weekly"),
    text.replace("13 |", "11 |"),
    text.replace("1.23M", "12x"),
    text + "\n" + line,
    text.replace("Jan 05", "Feb 05"),
    header,
  ])
    await assert.rejects(capture(invalid));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM provider_snapshots").get().n, 0);
  const future = line.replace("Jan 05", "Jan 06");
  assert.equal((await capture(header + future)).status, "partial");
  await assert.rejects(readProvider({ ...base, view: "series" }), /No matching/);
  await assert.rejects(getBars("FIX", "1d", undefined, undefined, 1, "investing"), /No matching/);
  const first = await capture(text);
  const original = await readProvider(base);
  assert.equal(original.quoteCheck, "match");
  assert.equal(original.skippedEvents, 1);
  assert.equal(original.rows[0].volume, 1230000);
  assert.equal(original.rows[0].volumeRounded, true);
  assert.equal(original.rows[1].volume, null);
  assert.equal(original.rows[0].adjClose, 11);
  const rejected = await capture(
    header.replace("Close | Adj. Close", "Price") + line.replace("12 | 11", "13").replace("1.23M", "1,000"),
  );
  const updated = await readProvider(base);
  assert.equal(updated.quoteCheck, "different");
  assert.equal(updated.rows[0].adjClose, null);
  assert.equal(updated.rows[0].volume, 1000);
  assert.equal(updated.rows[0].volumeRounded, false);
  assert.equal(rejected.status, "partial");
  const series = { ...base, view: "series" };
  assert.equal((await readProvider(series)).rows[0].close, 12);
  assert.equal((await getBars("FIX", "1d", undefined, undefined, 1, "investing"))?.[0].close, 12);
  const other = url.replace("fix-", "other-");
  for (const rows of [future, future + "\n" + line]) {
    const result = await capture(header + rows, other);
    assert.equal(result.status, "partial");
    const audit = await readProvider(base);
    assert.equal(audit.quarantined, true);
    assert.equal(audit.snapshotId, result.snapshotId);
    assert.equal((await readProvider({ ...series, snapshotId: result.snapshotId })).rows.length, 0);
    const accepted = await readProvider(series);
    assert.equal(accepted.snapshotId, first.snapshotId);
    assert.equal(accepted.url, url);
    const bars = await getBars("FIX", "1d", undefined, undefined, 1, "investing");
    assert.equal(bars?.[0].snapshotId, first.snapshotId);
    assert.equal(bars?.[0].trade_date, "2026-01-05");
  }
  const second = await capture(header.replace("Close | Adj. Close", "Price") + line.replace("12 | 11", "12"));

  const page = await readProvider({ ...series, limit: 1 });
  assert.equal(page.nextOffset, 1);
  assert.equal(page.rows[0].close, 12);
  assert.equal(page.rows[0].snapshotId, second.snapshotId);
  assert.equal((await readProvider({ ...series, offset: 1 })).rows[0].snapshotId, first.snapshotId);
  assert.equal((await readProvider({ ...series, snapshotId: first.snapshotId })).rows[0].close, 12);
  const daily = await getBars("fix", "1d", undefined, undefined, 2, "investing");
  assert.deepEqual(
    daily?.map((r: any) => [r.trade_date, r.close, r.rowSnapshotId]),
    [
      ["2026-01-02", 11, first.snapshotId],
      ["2026-01-05", 12, second.snapshotId],
    ],
  );
  const pinned = await getBars("FIX", "1d", "2026-01-05", "2026-01-05", 1, "investing", first.snapshotId);
  assert.equal(pinned?.[0].close, 12);
  const month = await getBars("FIX", "1mo", undefined, undefined, 1, "investing");
  assert.equal(month?.[0].volume, null);
  assert.equal(month?.[0].adj_close, null);
  assert.equal(month?.[0].close, 12);
  assert.equal(await getBars("FIX", "1d"), null);
  await assert.rejects(
    getBars("FIX", "1d", undefined, undefined, 1, "yahoo", first.snapshotId),
    /requires source/,
  );
  await assert.rejects(
    getBars("OTHER", "1d", undefined, undefined, 1, "investing", first.snapshotId),
    /No matching/,
  );
  const indicators = { symbol: "FIX", source: "investing" as const, indicators: ["SMA(2)"] };
  await assert.rejects(getIndicators(indicators), /adjusted closes/);
  await assert.rejects(getIndicators({ ...indicators, intraday: "1m" }), /require 1d/);
  const raw = await getIndicators({ ...indicators, basis: "raw" });
  assert.equal(raw.latest["SMA.sma"], 11.5);
  assert.equal(raw.snapshotId, second.snapshotId);
  assert.equal((await getIndicators({ ...indicators, snapshotId: first.snapshotId })).latest["SMA.sma"], 10.5);
  await capture(text.replace("1.23M", "-").replace("| - | 0%", "| 100 | 0%"));
  const volume = await getIndicators({ ...indicators, basis: "raw", indicators: ["OBV", "SMA(2)"] });
  assert.deepEqual(volume.series.map(row => row["OBV.obv"]), [0, null]);
  assert.equal(volume.latest["OBV.obv"], null);
  assert.equal(volume.latest["SMA.sma"], 11.5);
  await capture(header + line, other);
  assert.equal((await readProvider(series)).rows.length, 1);
  db.exec("INSERT INTO instruments(symbol,investing_id) VALUES ('FIX',88)");
  await assert.rejects(readProvider(series), /identities changed/);
  await assert.rejects(getBars("FIX", "1d", undefined, undefined, 1, "investing"), /identities changed/);
  assert.equal(
    JSON.parse((await readProvider({ ...base, view: "raw", snapshotId: first.snapshotId })).text).text,
    text,
  );
});

test("direct daily requests use the GraphQL ID, exclusive end and never archive rejected responses", async (t) => {
  const { db } = await executionFixture(t);
  const agent = new MockAgent();
  useMockAgent(agent);
  t.after(() => agent.close());
  const base = { dataset: "daily", symbol: "FIX" };
  const input = { ...base, from: "2026-01-01", to: "2026-01-06" };
  const endpoint = agent.get("https://api.investing.com");
  const path =
    "/api/financialdata/historical/77?start-date=2026-01-01&end-date=2026-01-05&time-frame=Daily&add-missing-rows=false";
  const run = () =>
    runWithInvestingRequestHandler(
      async () => {
        const investingAsset = {
          ticker: "FIX",
          investingID: "77",
          exchange: "NYSE",
          marketData: { latestPrice: { value: 12, date: "2026-01-05T21:00:00Z" } },
        };
        return { status: 200, text: JSON.stringify({ data: { investingAsset } }) };
      },
      () => syncProvider(input),
    );
  await assert.rejects(syncProvider({ ...input, from: input.to }), /from < to/);
  await assert.rejects(
    syncProvider({ ...input, page: { url: "https://www.investing.com/etfs/fix-historical-data", text: "a" } }),
    /Date ranges/,
  );
  const bar = {
    rowDateTimestamp: "2026-01-05T00:00:00Z",
    last_openRaw: "11.5",
    last_closeRaw: "12",
    last_maxRaw: "13",
    last_minRaw: "11",
    volumeRaw: 12001234,
  };
  endpoint.intercept({ path }).reply(403, "403");
  await assert.rejects(run(), /historical HTTP 403/);
  for (const data of [
    [],
    [bar, bar],
    [{ ...bar, last_maxRaw: 10 }],
    [{ ...bar, rowDateTimestamp: "2026-01-06T00:00:00Z" }],
    [{ ...bar, volumeRaw: -1 }],
  ]) {
    endpoint.intercept({ path }).reply(200, { data });
    await assert.rejects(run(), /Investing historical/);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM provider_snapshots").get().n, 0);
  endpoint.intercept({ path }).reply(200, { data: [bar] });
  await run();
  agent.assertNoPendingInterceptors();
  const saved = await readProvider(base);
  assert.equal(saved.source, "investing_rest");
  assert.equal(saved.quoteCheck, "match");
  assert.equal(saved.rows[0].volume, 12001234);
  assert.equal(saved.rows[0].adjClose, null);
  const bars = await getBars("FIX", "1d", undefined, undefined, 1, "investing");
  assert.equal(bars?.[0].origin, "investing_rest");
  assert.equal(bars?.[0].volumeRounded, false);
});

test("alias registration cannot create a second Yahoo owner", async (t) => {
  const { db } = await executionFixture(t);
  db.exec("INSERT INTO instruments(symbol,yahoo_symbol,investing_id) VALUES('LOCAL','FIX',77)");
  const result = await collect({ marketData: { latestPrice: { value: 12 } } });
  assert.equal(result.status, "failed");
  assert.equal(db.prepare("SELECT count(*) n FROM instruments").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM provider_snapshots").get().n, 0);
  await assert.rejects(syncProvider({ symbol: "FIX", dataset: "quote" }), /already bound/);
});

test("raw paging accepts an offset beyond a million and standard requests reject it", async (t) => {
  const { db } = await executionFixture(t);
  const raw = JSON.stringify({ text: "x".repeat(1000000), graphql: ["y".repeat(1024)] });
  const snapshotId = archiveSnapshot(db, "investing", "daily", "FIX", {}, raw, {});
  const args = { dataset: "daily", symbol: "FIX", snapshotId, view: "raw", limit: 1 };
  const next = (await readProvider({ ...args, offset: 999936 })).nextOffset;
  assert.equal(next, 1000448);
  assert.equal((await readProvider({ ...args, offset: next })).text, raw.slice(next, next + 512));
  await assert.rejects(readProvider({ ...args, view: "series", offset: next }), /offset/);
});

test("exact arithmetic and exchange-local quote checks", () => {
  assert.equal(decimalDifference("1e-9", "2.0e-9"), "-0.000000001");
  assert.equal(decimalDifference("-10.5", "-11.5"), "1");
  const bar = {
    date: "2026-01-05",
    close: 12,
    open: 11,
    high: 13,
    low: 11,
    volume: 1,
    volumeRounded: false,
    adjClose: null,
  };
  const check = (latestPriceAt: string) =>
    checkDailyQuote([bar], { latestPriceAt, latestPrice: 15, identity: { exchange: "NYSE" } });
  for (const exchange of [null, "  ", "NYSE Arca", "XNAS", "NASDAQ Global Select Market"]) {
    const quote = { latestPriceAt: "2026-01-05T15:00:00Z", latestPrice: 12, identity: { exchange } };
    assert.equal(checkDailyQuote([bar], quote), "unconfirmed");
  }
  assert.equal(check("2026-01-06T21:00:00.000Z"), "no_common_date");
  assert.equal(check("2026-01-05T00:10:00.000Z"), "unconfirmed");
  assert.equal(check("2026-01-05T15:00:00.000Z"), "unconfirmed");
  assert.equal(check("2026-01-05T20:59:59.999Z"), "different");
  assert.equal(check("2026-01-06T00:10:00.000Z"), "unconfirmed");
});

test("previously accepted daily snapshots must still pass current session checks", async (t) => {
  const { db } = await executionFixture(t);
  const snapshotId = archiveSnapshot(db, "investing", "daily", "FIX", { symbol: "FIX" }, "{}", {
    identity: { investingId: 77, exchange: "NYSE" }, url: "legacy", quoteCheck: "no_common_date",
    latestPriceAt: "2026-01-06T00:10:00Z", latestPrice: 11, bars: [{ date: "2026-01-06", close: 12 }],
  });
  const args = { dataset: "daily", symbol: "FIX", view: "series" };
  await assert.rejects(readProvider(args), /No matching/);
  assert.deepEqual((await readProvider({ ...args, snapshotId })).rows, []);
  assert.equal((await readProvider({ ...args, view: "data" })).rows.length, 1);
});

test("daily and quote history filter every revision by venue before selecting winners", async (t) => {
  const { db } = await executionFixture(t);
  db.exec("INSERT INTO instruments(symbol,exchange,investing_id) VALUES ('FIX','NYQ',77)");
  const save = (dataset: string, exchange: string, day: string) => {
    const date = "2026-01-" + day;
    return archiveSnapshot(db, "investing", dataset, "FIX", { symbol: "FIX" }, "{}", {
      identity: { investingId: 77, exchange }, url: "same", quoteCheck: "match",
      latestPriceAt: date + "T21:00:00Z", latestPrice: 11, bars: [{ date, close: 11 }],
    });
  };
  for (const dataset of ["daily", "quote"]) {
    save(dataset, "LSE", "05");
    const good = save(dataset, "NYSE", "06");
    if (dataset === "daily") save(dataset, "LSE", "07");
    const args = { dataset, symbol: "FIX", view: dataset === "daily" ? "series" : "prices" };
    const result = await readProvider(args);
    assert.equal(result.snapshotId, good);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].snapshotId, good);
  }
  const bars = await getBars("FIX", "1d", undefined, undefined, 10, "investing");
  assert.deepEqual(bars.map((r: any) => r.trade_date), ["2026-01-06"]);
});
