import assert from "node:assert/strict";
import test from "node:test";
import type { FinancialField } from "../src/providers/types.js";
import { assertInvestingHistory, recentYahooActual } from "./canary-quality.js";

const now = Date.parse("2026-12-30T00:00:00Z");
const columns = ["epsactual", "startdatetime", "ticker"];
const envelope = (result: object) => ({ finance: { result: [result] } });

test("Yahoo nested and flat calendars select the latest AAPL actual, including zero EPS", () => {
  const rows = [
    [null, "2026-12-30", "AAPL"],
    [1, "2026-12-29", "MSFT"],
    [0, "2026-12-28T00:30:00+0100", "AAPL"],
    [2, "2026-11-01", "AAPL"],
  ];
  const nested = { documents: [{ columns: columns.map((id) => ({ id })), rows }] };
  for (const result of [nested, { columns, rows }]) {
    assert.equal(recentYahooActual(envelope(result), "AAPL", now), "2026-12-27");
  }
});

test("Yahoo rejects malformed documents, columns, rows and invalid dates", () => {
  const rows = [[1, "2026-12-29", "AAPL"]];
  for (const result of [
    { columns: [...columns, "ticker"], rows },
    { columns: ["ticker", "startdatetime"], rows },
    { columns, rows: [[1]] },
    { columns, rows: [[1, "2026-11-31", "AAPL"]] },
  ]) {
    assert.throws(() => recentYahooActual(envelope(result), "AAPL", now), /calendar/);
  }
});

test("Yahoo freshness retains the 150 day limit and one day clock tolerance", () => {
  const check = (days: number) => {
    const rows = [[1, new Date(now - days * 86_400_000).toISOString(), "AAPL"]];
    return recentYahooActual(envelope({ columns, rows }), "AAPL", now);
  };
  assert.doesNotThrow(() => check(150));
  assert.doesNotThrow(() => check(-1));
  assert.throws(() => check(151), /no recent/);
  assert.throws(() => check(-2), /no recent/);
});

const fields: FinancialField[] = [];
for (const statementType of ["INCOME", "BALANCE", "CASHFLOW"] as const) {
  for (const periodType of ["ANNUAL", "QUARTERLY"] as const) {
    for (let year = 2014; year <= 2025; year++) {
      fields.push({
        statementType, periodType, periodEnd: year + "-09-30", source: "investing",
        providerKey: "metric", fieldName: "Metric", currency: "UNKNOWN", value: 0,
      });
    }
  }
}

test("Investing counts unknown currency and requires 12 distinct dates in each series", () => {
  assert.doesNotThrow(() => assertInvestingHistory(fields, "AAPL"));
  for (const omitted of fields.filter((field) => field.periodEnd === "2025-09-30")) {
    const short = fields.filter((field) => field !== omitted);
    const duplicate = { ...omitted, periodEnd: "2024-09-30" };
    short.push(duplicate, { ...duplicate, providerKey: "other", fieldName: "Other" });
    assert.throws(
      () => assertInvestingHistory(short, "AAPL"),
      new RegExp(`${omitted.periodType} ${omitted.statementType} history: 11/12`),
    );
  }
});

test("Investing excludes invalid observations and both sides of conflicts even with unknown currency", () => {
  const [first, ...rest] = fields;
  for (const replacements of [
    [{ ...first, periodEnd: "2014-09-31" }],
    [{ ...first, providerKey: " " }],
    [{ ...first, value: null }],
    [first, { ...first, value: 1 }],
    [first, { ...first, currency: "USD" }],
    [first, { ...first, providerKey: "collision" }],
  ]) {
    assert.throws(() => assertInvestingHistory([...rest, ...replacements], "AAPL"), /ANNUAL INCOME history: 11\/12/);
  }
});
