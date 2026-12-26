import assert from "node:assert/strict";
import { test } from "node:test";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { getIndicators } from "../src/services/indicator.service.js";
import { getIntradayBars } from "../src/services/query.service.js";
import { execute } from "../src/services/yahoo-command.js";
import { project } from "../src/services/yahoo-project.js";
import { executionFixture } from "./yahoo-execution-fixture.js";

const now = () => Date.parse("2026-12-25T12:00:00Z");
const manifest = { datasets: ["chart"], outputs: ["standard"], includeDiscovery: false };

test("extended hours stay archived without changing regular bars or SMA", async t => {
  const { db } = await executionFixture(t);
  const symbol = "AAPL", from = "2026-12-23", to = "2026-12-24";
  const close = Date.parse(from + "T21:00:00Z") / 1000;
  const transport = new YahooCaptureTransport({ now, fetcher: async raw => {
    const query = new URL(raw).searchParams;
    const interval = query.get("interval");
    const extended = query.get("includePrePost") === "true";
    const timestamp = interval === "1m" ? [300, 240, 180, 120, 60].map(s => close - s) : [close - 23400];
    const prices = interval === "1m" ? [10, 11, 12, 13, 14] : [12];
    if (extended) {
      timestamp.push(close + 60);
      prices.push(24);
    }
    const meta = { symbol, currency: "USD", dataGranularity: interval, gmtoffset: -18000,
      currentTradingPeriod: { regular: { start: close - 23400, end: close } } };
    return Response.json({ chart: { result: [{ meta, timestamp, indicators: { quote: [{ close: prices }] } }] } });
  } });
  const result = await execute({ ...manifest, symbols: [symbol], from, to }, { now, transport });
  assert.equal(result.exitCode, 0, JSON.stringify(result.parts));
  const extended = db.prepare("SELECT * FROM yahoo_captures WHERE variant LIKE '1m:extended:%'").get()!;
  assert.ok(extended);
  const read = async () => (await getIntradayBars(symbol, "1m", from, from)).bars.map(b => Number(b.close));
  assert.deepEqual(await read(), [10, 11, 12, 13, 14]);

  // Simulate a previous writer that projected the extended response. Keep an
  // unrelated observation outside the refreshed window, even with the same clock.
  const id = db.prepare("SELECT id FROM instruments WHERE symbol='AAPL'").get()!.id;
  const at = now() - 1000;
  db.prepare("UPDATE yahoo_captures SET fetched_at=? WHERE id=?").run(new Date(at).toISOString(), extended.id);
  db.prepare("INSERT INTO yahoo_projection_receipts(run_id,capture_id,digest,instrument_id) VALUES(?,?,?,?)")
    .run(extended.run_id, extended.id, extended.digest, id);
  const add = db.prepare(`INSERT INTO intraday_bars(instrument_id,ts,bar_interval,close,source,yahoo_observed_at_ms)
    VALUES(?,?,'1m','24','yahoo',?)`);
  add.run(id, "2026-12-23 21:01:00", at);
  add.run(id, "2026-12-22 21:01:00", at);
  assert.equal((await read()).length, 6);
  await project(db, String(extended.run_id), String(extended.run_id));
  assert.ok(db.prepare("SELECT 1 FROM intraday_bars WHERE ts='2026-12-22 21:01:00'").get());
  const sma = await getIndicators({ symbol, intraday: "1m", indicators: ["SMA(5)"], from, to: from, limit: 1 });
  assert.deepEqual(await read(), [10, 11, 12, 13, 14]);
  assert.equal(sma.latest["SMA.sma"], 12);
  assert.equal(sma.asOf, "2026-12-23 20:59:00");
});

for (const mixed of [true, false]) {
  test(mixed ? "only inconsistent daily ranges are skipped, including replay" : "no valid daily ranges fails closed", async t => {
    const { db } = await executionFixture(t);
    const symbol = "0700.HK";
    const timestamp = [21, 22, 23].map(day => Date.parse(`2026-12-${day}T01:30:00Z`) / 1000);
    const quote = { close: [10, 11, 12], low: [9, 13, 10], high: mixed ? [12, 12, 13] : [8, 12, 11] };
    const meta = { symbol, currency: "HKD", dataGranularity: "1d" };
    const transport = new YahooCaptureTransport({ now, fetcher: async () =>
      Response.json({ chart: { result: [{ meta, timestamp, indicators: { quote: [quote] } }] } }) });
    const result = await execute({ ...manifest, symbols: [symbol], depth: 1, from: "2026-12-21", to: "2026-12-24" },
      { now, transport });
    assert.equal(result.exitCode, mixed ? 2 : 1, JSON.stringify(result.parts));
    const bars = () => db.prepare("SELECT trade_date FROM daily_bars ORDER BY trade_date").all().map(r => r.trade_date);
    assert.deepEqual(bars(), mixed ? ["2026-12-21", "2026-12-23"] : []);
    if (!mixed) return;
    assert.match(JSON.stringify(result), /2026-12-22/);
    const { run_id } = db.prepare("SELECT run_id FROM yahoo_captures").get()!;
    const replay = await project(db, String(run_id), String(run_id));
    assert.equal(replay.status, "limited");
    assert.match(replay.reasons.join(), /2026-12-22/);
    assert.deepEqual(bars(), ["2026-12-21", "2026-12-23"]);
    assert.equal(db.prepare("SELECT last_bar_date FROM sync_state").get()?.last_bar_date, "2026-12-23");
  });
}
