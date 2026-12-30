import assert from "node:assert/strict";
import test from "node:test";
import { fetchInvestingSnapshot, runWithInvestingRequestHandler } from "../src/providers/investing.js";
import { assessInvestingFinancials, validateInvestingSnapshot } from "../src/providers/investing-quality.js";
import { compareProviders } from "../src/services/provider-data.js";
import { syncInvesting, replayInvestingSnapshot } from "../src/services/sync.service.js";
import { recordVersion } from "../src/services/yahoo-quality.js";
import { archiveSnapshot } from "../src/storage/provider-snapshots.js";
import { executionFixture } from "./yahoo-execution-fixture.js";

function fixtureHandler(period = {}, token = "1.000001") {
  const investingAsset = {
    ticker: "FIX", exchange: "NYSE", investingID: 77,
    financials: { incomeStatement: { reports: [{
      period_end_date: "2025-02-27",
      indicators: {
        total_revenues_standard: { value: "TOKEN" },
        basic_weighted_average_shares_outstanding: { value: "-.12e+1" },
        dividend_per_share: { value: "+1.000001" },
      },
    }] } },
    earnings2: { futureQuarterlyForecast: { periods: [
      { report_year: 2025, report_month: 3, eps_forecast: 1, revenue_forecast: 100, ...period },
    ] } },
  };
  const text = JSON.stringify({ data: { investingAsset } }).replace('"TOKEN"', token);
  return async () => ({ status: 200, text });
}

function fetchFixture(period = {}, token = "1.000001") {
  return runWithInvestingRequestHandler(fixtureHandler(period, token), () => fetchInvestingSnapshot("FIX"));
}

test("scale money and shares exactly, retain per-share units and distinguish rounded duplicates", async () => {
  const snapshot = await fetchFixture();
  assert.deepEqual(snapshot.financials.map(f => f.valueText), ["1000001", "-1200000", "1.000001"]);
  assert.equal(snapshot.financials[0].value, 1000001);
  const fields = await Promise.all(["9007199254.740992", "9007199254.740993"].map(async token =>
    (await fetchFixture({}, token)).financials[0]));
  assert.equal(fields[0].value, fields[1].value);
  assert.deepEqual(fields.map(f => f.valueText), ["9007199254740992", "9007199254740993"]);
  const [row] = assessInvestingFinancials(fields);
  assert.ok(row.flags.includes("conflict"));
  assert.equal(row.field.valueText, undefined);
});

test("invalid numeric input and quarterly periods fail validation after archive round trip", async () => {
  for (const period of [
    ...["N/A", "", false, "1e999"].map(eps_forecast => ({ eps_forecast })),
    ...[null, 0, 13, 3.5, "3"].map(report_month => ({ report_month })),
    ...[null, 0, 10000, 2025.5, "2025"].map(report_year => ({ report_year })),
  ]) {
    const snapshot = await fetchFixture(period);
    assert.throws(() => validateInvestingSnapshot(snapshot), /invalid/);
    assert.throws(() => validateInvestingSnapshot(JSON.parse(JSON.stringify(snapshot))), /invalid/);
  }
  const valid = await fetchFixture({ eps_forecast: null });
  validateInvestingSnapshot(valid);
  const replay = JSON.parse(JSON.stringify(valid));
  replay.earnings[0].epsForecast = "N/A";
  assert.throws(() => validateInvestingSnapshot(replay), /epsForecast/);
});

test("monthEnd ignores impossible dates and subtracts exact archived tokens", async t => {
  const { db } = await executionFixture(t);
  db.exec("INSERT INTO instruments(symbol,investing_id,exchange) VALUES('FIX',77,'NYSE')");
  const snapshot = await fetchFixture({}, "1.00000100000000001");
  const field = { ...snapshot.financials[0], currency: "USD" };
  snapshot.financials = [field, { ...field, periodEnd: "2025-02-30" }];
  const snapshotId = archiveSnapshot(db, "investing", "snapshot", "FIX",
    { symbol: "FIX", currencyPolicy: "reported-only" }, "[]", snapshot);
  recordVersion(db, { entityKey: "FIX|INCOME|ANNUAL|2025-02-28|Total Revenue|reported|USD",
    projection: true, observedAt: 1, availableAt: 1, value: "1000001" });
  const { rows } = await compareProviders({ symbol: "FIX", period: "ANNUAL", metric: "revenue",
    alignment: "monthEnd", snapshotId });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].aligned, false);
  assert.equal(rows[0].status, "untrustedInvesting");
  assert.equal(rows[1].aligned, true);
  assert.equal(rows[1].difference, "0.00000000001");
});

test("sync and offline replay both reject malformed earnings before registration", async t => {
  const { db } = await executionFixture(t);
  for (const period of [{ eps_forecast: "N/A" }, { report_month: 13 }, { report_year: null }]) {
    const result = await runWithInvestingRequestHandler(fixtureHandler(period), () =>
      syncInvesting("FIX", { register: true }));
    assert.equal(result.status, "failed");
    assert.ok(result.snapshotId);
    await assert.rejects(replayInvestingSnapshot("FIX", result.snapshotId), /invalid/);
    for (const table of ["instruments", "earnings", "dividends_summary"]) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
    }
  }
});

test("offline projection binds the exact scaled decimal beyond safe integers", async t => {
  const { db } = await executionFixture(t);
  db.exec("INSERT INTO instruments(symbol,investing_id,exchange) VALUES('FIX',77,'NYSE')");
  const snapshot = await fetchFixture({}, "9007199254.740993");
  snapshot.financials[0].currency = "USD";
  const id = archiveSnapshot(db, "investing", "snapshot", "FIX",
    { symbol: "FIX", currencyPolicy: "reported-only" }, "[]", snapshot);
  await replayInvestingSnapshot("FIX", id);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get().value, "9007199254740993.0000");
});

test("a malformed or missing EPS cannot erase a previously confirmed value", async t => {
  const { db } = await executionFixture(t);
  const sync = (eps_forecast: unknown) => runWithInvestingRequestHandler(
    fixtureHandler({ eps_forecast }), () => syncInvesting("FIX", { register: true }));
  const stored = () => db.prepare("SELECT eps_forecast FROM earnings").get().eps_forecast;
  assert.equal((await sync(8)).status, "success");
  assert.equal(stored(), "8.0000");
  const bad = await sync("N/A");
  assert.equal(bad.status, "failed");
  assert.ok(bad.snapshotId);
  await assert.rejects(replayInvestingSnapshot("FIX", bad.snapshotId), /invalid/);
  assert.equal(stored(), "8.0000");
  assert.equal((await sync(null)).status, "success");
  assert.equal(stored(), "8.0000");
});
