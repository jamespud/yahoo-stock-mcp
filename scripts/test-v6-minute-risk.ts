import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { getIndicators } from "../src/services/indicator.service.js";
import { getIntradayBars } from "../src/services/query.service.js";
import { execute } from "../src/services/yahoo-command.js";
import { executionFixture } from "./yahoo-execution-fixture.js";

const symbol = "AAPL";
const day = "2026-12-21";
const start = Date.parse(day + "T14:30:00Z");
const observed = Date.parse("2026-12-25T12:00:00.123Z");
const zero = { affectedCount: 0, windowCount: 0, excludedCount: 0, windows: [], truncated: false };

async function fixture(t: TestContext, options: {
  at?: number;
  minutes?: number;
  windows?: number;
  windowStep?: number;
  cutoff?: number;
  periods?: { start: number; end: number }[];
  ticker?: string;
  exchange?: string;
  currency?: string;
  corrected?: boolean;
} = {}) {
  const { db } = await executionFixture(t);
  const at = (options.at ?? start) / 1000;
  const ticker = options.ticker ?? symbol;
  const now = () => options.cutoff ?? observed;
  const transport = new YahooCaptureTransport({ now, fetcher: async raw => {
    const interval = new URL(raw).searchParams.get("interval");
    const minute = interval === "1m", five = interval === "5m";
    const count = minute ? options.minutes ?? 7 : five ? options.windows ?? 1 : 1;
    const timestamp = Array.from({ length: count }, (_, i) => at + i * (minute ? 60 : options.windowStep ?? 300));
    const meta = {
      symbol: ticker, currency: options.currency ?? "USD", exchangeName: options.exchange ?? "NMS",
      dataGranularity: interval, tradingPeriods: { regular: [options.periods ?? [{ start: at, end: at + 23400 }]] },
    };
    const prices = timestamp.map((_, i) => minute ? [10, 11, 12, 11, 12, 13, 14][i] ?? 12 : 12);
    const open = [...prices], low = [...prices];
    if (five) open[0] = low[0] = 10;
    const volume = timestamp.map((_, i) => minute && i === 3 ? (options.corrected ? 176892 : 2578671)
      : five && i === 0 ? 176896 : 1);
    const quote = { open, high: prices, low, close: prices, volume };
    return Response.json({ chart: { result: [{ meta, timestamp, indicators: { quote: [quote] } }] } });
  } });
  const result = await execute({
    symbols: [ticker], datasets: ["chart"], outputs: ["standard"], includeDiscovery: false,
    from: day, to: "2026-12-24",
  }, { now, transport });
  assert.notEqual(result.exitCode, 1, JSON.stringify(result.parts));
  return db;
}

test("retained Yahoo minutes identify their disputed native window even outside the returned page", async t => {
  await fixture(t);
  const five = await getIntradayBars(symbol, "5m", day, day);
  assert.equal(five?.qualityGapCount, 1);
  assert.ok(!("minuteRisk" in five));
  const { runId, captureId } = five!.qualityGaps[0];
  const prices = await getIntradayBars(symbol, "1m", day, day);
  assert.equal(prices?.qualityGapCount, 0);
  assert.equal(prices?.bars[3].volume, 2578671);
  assert.deepEqual(prices?.minuteRisk, {
    affectedCount: 5, windowCount: 1, excludedCount: 0, truncated: false,
    windows: [{ market: "US", symbol, windowStartMs: start, differenceFields: ["volume"],
      qualityEffectiveAt: observed, runId, captureId }],
  });
  assert.deepEqual(prices.bars.map(b => b.disputedWindowStartMs),
    [start, start, start, start, start, undefined, undefined]);
  const latest = await getIntradayBars(symbol, "1m", day, day, 1);
  assert.deepEqual(latest?.minuteRisk, prices.minuteRisk);
  assert.ok(!("disputedWindowStartMs" in latest!.bars[0]));
  const first = await getIntradayBars(symbol, "1m", day, day, 1, "asc");
  assert.equal(first?.bars[0].disputedWindowStartMs, start);
  assert.deepEqual(first?.minuteRisk, prices.minuteRisk);
  assert.deepEqual((await getIntradayBars(symbol, "1m", "2026-12-22"))?.minuteRisk, zero);
});

test("OBV still uses suspect volume and reports only its actual input risk", async t => {
  await fixture(t);
  const req = { symbol, intraday: "1m" as const, indicators: ["OBV"], from: day, to: day };
  const obv = await getIndicators({ ...req, limit: 7 });
  assert.equal(obv.latest["OBV.obv"], -2578666);
  assert.equal(obv.minuteRisk?.affectedCount, 5);
  assert.equal(obv.series[3].disputedWindowStartMs, start);
  assert.match(obv.warnings.join(), /used.*disputed/i);
  const tail = await getIndicators({ ...req, limit: 2 });
  assert.deepEqual(tail.minuteRisk, zero);
  assert.deepEqual(tail.warnings, []);
});

test("warm-up alone can carry risk and the output tail remains unmarked", async t => {
  await fixture(t);
  const result = await getIndicators({ symbol, intraday: "1m", indicators: ["SMA(5)"], limit: 1 });
  assert.equal(result.latest["SMA.sma"], 12.4);
  assert.equal(result.minuteRisk?.affectedCount, 3);
  assert.equal(result.minuteRisk?.windowCount, 1);
  assert.match(result.warnings.join(), /used.*disputed/i);
  assert.ok(!("disputedWindowStartMs" in result.series[0]));
});

test("truncation affects only window details, with stable ordering even on descending reads", async t => {
  await fixture(t, { minutes: 110, windows: 22 });
  const result = await getIntradayBars(symbol, "1m", day, day);
  assert.equal(result?.minuteRisk?.affectedCount, 110);
  assert.equal(result.minuteRisk.windowCount, 22);
  assert.equal(result.minuteRisk.truncated, true);
  assert.equal(result.minuteRisk.windows.length, 20);
  assert.equal(result.minuteRisk.windows[0].windowStartMs, start);
  assert.equal(result.minuteRisk.windows[19].windowStartMs, start + 95 * 60000);
  assert.equal(result.bars.filter(b => b.disputedWindowStartMs != null).length, 110);
  assert.equal(result.bars.at(-1)?.disputedWindowStartMs, start + 105 * 60000);
  const tail = await getIndicators({ symbol, intraday: "1m", indicators: ["OBV"], limit: 1 });
  assert.equal(tail.minuteRisk?.affectedCount, 1);
  assert.equal(tail.minuteRisk.windows[0].windowStartMs, start + 105 * 60000);
  assert.equal(tail.minuteRisk.truncated, false);
});

test("only matching published Yahoo versions count, including when a different source shares the clock", async t => {
  const db = await fixture(t);
  db.exec(`UPDATE intraday_bars SET source='investing' WHERE bar_interval='1m' AND ts='2026-12-21 14:30:00';
    UPDATE intraday_bars SET yahoo_observed_at_ms=yahoo_observed_at_ms-1 WHERE bar_interval='1m' AND ts='2026-12-21 14:31:00';
    UPDATE intraday_bars SET yahoo_observed_at_ms=yahoo_observed_at_ms+1 WHERE bar_interval='1m' AND ts='2026-12-21 14:32:00';
    UPDATE intraday_bars SET yahoo_observed_at_ms=NULL WHERE bar_interval='1m' AND ts='2026-12-21 14:33:00'`);
  const result = await getIntradayBars(symbol, "1m");
  assert.equal(result?.minuteRisk?.affectedCount, 1);
  assert.deepEqual(result.bars.map(b => b.disputedWindowStartMs),
    [undefined, undefined, undefined, undefined, start, undefined, undefined]);
  assert.equal(result.qualityGapCount, 0);
});

test("a non-aligned native start across UTC midnight marks only exact in-range minutes", async t => {
  const at = Date.parse(day + "T23:58:00Z");
  const db = await fixture(t, { at, ticker: "0700.HK", currency: "HKD", exchange: "HKG" });
  // A separate one-minute candidate inside the time span is not one of T..T+4.
  for (const table of ["intraday_bars", "yahoo_intraday_evidence"]) {
    db.exec(`UPDATE ${table} SET ts='2026-12-22 00:01:30' WHERE bar_interval='1m' AND ts='2026-12-22 00:04:00'`);
  }
  const first = await getIntradayBars("0700.HK", "1m", day, day);
  assert.equal(first?.minuteRisk?.affectedCount, 2);
  const second = await getIntradayBars("0700.HK", "1m", "2026-12-22", "2026-12-22");
  assert.equal(second?.minuteRisk?.affectedCount, 3);
  assert.equal(second.minuteRisk.windows[0].market, "HK");
  assert.equal(second.minuteRisk.windows[0].windowStartMs, at);
  assert.deepEqual(second.bars.map(b => b.disputedWindowStartMs), [at, at, undefined, at, undefined]);
});

test("corrected, incomplete, lunch-break and early-close windows do not imply minute risk", async t => {
  const at = start / 1000;
  for (const options of [
    { corrected: true },
    { minutes: 4 },
    { minutes: 5, cutoff: start + 270000 },
    { periods: [{ start: at, end: at + 120 }, { start: at + 180, end: at + 600 }] },
    { periods: [{ start: at, end: at + 180 }] },
  ]) {
    await t.test(JSON.stringify(options), async child => {
      await fixture(child, options);
      const prices = await getIntradayBars(symbol, "1m");
      assert.ok(prices?.bars.length);
      assert.deepEqual(prices.minuteRisk, zero);
      assert.ok(prices.bars.every(b => !("disputedWindowStartMs" in b)));
      const result = await getIndicators({ symbol, intraday: "1m", indicators: ["OBV"], limit: 10 });
      assert.deepEqual(result.minuteRisk, zero);
      assert.match(result.warnings.join(), /warm-up/);
      if ("corrected" in options) assert.equal(result.latest["OBV.obv"], -176887);
    });
  }
});

test("unreadable evidence fails both reads and leaves the shared connection usable", async t => {
  const db = await fixture(t);
  db.exec("ALTER TABLE yahoo_intraday_evidence RENAME TO unavailable");
  await assert.rejects(getIntradayBars(symbol, "1m"), /yahoo_intraday_evidence/);
  await assert.rejects(getIndicators({ symbol, intraday: "1m", indicators: ["OBV"] }), /yahoo_intraday_evidence/);
  db.exec("BEGIN; ROLLBACK");
});

test("legacy non-Yahoo timestamps and large volumes survive a 1m read without false attribution", async t => {
  const { db } = await executionFixture(t);
  db.exec(`INSERT INTO instruments(id,symbol) VALUES(1,'FIX');
    INSERT INTO intraday_bars(instrument_id,ts,bar_interval,close,volume,source)
    VALUES(1,'2026-12-21T14:31:00.000Z','1m','13',9007199254740993,'other')`);
  const prices = await getIntradayBars("FIX", "1m");
  assert.deepEqual(prices?.minuteRisk, zero);
  assert.equal(prices.bars[0].ts, "2026-12-21T14:31:00.000Z");
  assert.equal(prices.bars[0].volume, "9007199254740993");
  const result = await getIndicators({ symbol: "FIX", intraday: "1m", indicators: ["OBV"] });
  assert.equal(result.asOf, "2026-12-21T14:31:00.000Z");
  assert.deepEqual(result.minuteRisk, zero);
});

test("different capture markets cannot corroborate a window on an unknown venue", async t => {
  const db = await fixture(t, { exchange: "UNKNOWN" });
  db.exec(`UPDATE yahoo_captures SET query_json=json_set(query_json,'$.region','HK')
    WHERE json_extract(query_json,'$.interval')='1m'`);
  const prices = await getIntradayBars(symbol, "1m");
  assert.deepEqual(prices?.minuteRisk, zero);
});

test("a changed Yahoo mapping cannot transfer a previous ticker's dispute to the new ticker", async t => {
  const db = await fixture(t);
  db.exec("UPDATE instruments SET yahoo_symbol='MSFT' WHERE symbol='AAPL'");
  const prices = await getIntradayBars("MSFT", "1m");
  assert.deepEqual(prices?.minuteRisk, zero);
});

test("overlapping disputed starts count a shared minute once and keep its earliest marker", async t => {
  await fixture(t, { windows: 2, windowStep: 60 });
  const prices = await getIntradayBars(symbol, "1m");
  assert.equal(prices?.minuteRisk?.windowCount, 2);
  assert.equal(prices.minuteRisk.affectedCount, 6);
  assert.deepEqual(prices.bars.map(b => b.disputedWindowStartMs),
    [start, start, start, start, start, start + 60000, undefined]);
});

test("a 1m conflict stays withheld and prevents a cross-interval dispute", async t => {
  const db = await fixture(t);
  db.exec(`UPDATE yahoo_intraday_evidence SET status='conflict'
      WHERE bar_interval='1m' AND ts='2026-12-21 14:33:00';
    DELETE FROM intraday_bars WHERE bar_interval='1m' AND ts='2026-12-21 14:33:00'`);
  const prices = await getIntradayBars(symbol, "1m");
  assert.equal(prices?.bars.length, 6);
  assert.equal(prices.qualityGapCount, 1);
  assert.equal(prices.qualityGaps[0].qualityStatus, "conflict");
  assert.deepEqual(prices.minuteRisk, zero);
});
