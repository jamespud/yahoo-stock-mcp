import assert from "node:assert/strict";
import { fetchInvestingSnapshot, runWithInvestingRequestHandler } from "../src/providers/investing.js";
import { assessInvestingFinancials, trustedInvestingFinancials } from "../src/providers/investing-quality.js";
import type { FinancialField } from "../src/providers/types.js";

const base: FinancialField = {
  statementType: "INCOME",
  periodType: "ANNUAL",
  periodEnd: "2024-09-30",
  providerKey: "net_income",
  fieldName: "Net Income",
  value: 0,
  currency: "USD",
  source: "investing",
};
const quarterly: FinancialField = { ...base, periodType: "QUARTERLY", value: -1 };
assert.deepEqual(trustedInvestingFinancials([base, { ...base }, quarterly]), [base, quarterly]);
for (const value of [null, NaN, Infinity]) {
  assert.deepEqual(assessInvestingFinancials([{ ...base, value }])[0].flags, ["invalid"]);
}
for (const other of [
  { ...base, value: 1 },
  { ...base, currency: "EUR" },
]) {
  for (const fields of [
    [base, other],
    [other, base],
  ]) {
    const rows = assessInvestingFinancials(fields);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].flags, ["conflict"]);
    assert.equal(rows[0].field.value, null);
    assert.deepEqual(trustedInvestingFinancials(fields), []);
  }
}
assert.deepEqual(trustedInvestingFinancials([base, { ...base, providerKey: "other" }]), []);
assert.deepEqual(trustedInvestingFinancials([{ ...base, valueText: "1" }]), []);
assert.deepEqual(trustedInvestingFinancials([{ ...base, valueText: "N/A" }]), []);
assert.deepEqual(trustedInvestingFinancials([base, { ...base, valueText: "0.000" }]), [base]);
const bad = { ...base, periodEnd: "2024-02-30", currency: "UNKNOWN" };
assert.deepEqual(assessInvestingFinancials([bad, { ...bad, value: 1 }])[0].flags, [
  "conflict",
  "unknownCurrency",
  "invalid",
]);

const report = (value: unknown, period_end_date: string | null = base.periodEnd) => ({
  period_end_date,
  indicators: { net_income: { name: base.fieldName, value } },
});
const investingAsset = {
  ticker: "TEST",
  exchange: "NASDAQ",
  investingID: 42,
  financials: {
    incomeStatement: { reports: [report(1), report(2), report(1), report(" ", null), report("3", "2023-09-30")] },
  },
  earnings2: {
    annualForecast: { periods: [{ report_year: 2024 }] },
    futureQuarterlyForecast: { periods: [{ report_year: 2025, report_month: 3 }] },
  },
};
const snapshot = await runWithInvestingRequestHandler(
  async () => ({ status: 200, text: JSON.stringify({ data: { investingAsset } }) }),
  () => fetchInvestingSnapshot("TEST"),
);
assert.deepEqual(
  snapshot.earnings.map((e) => [e.periodType, e.reportMonth, e.reportDate]),
  [
    ["ANNUAL", null, null],
    ["QUARTERLY", 3, null],
  ],
);
const raw = snapshot.financials;
assert.ok(raw.every((f) => f.currency === "UNKNOWN"));
assert.deepEqual(trustedInvestingFinancials(raw), []);
const assessed = assessInvestingFinancials(raw);
assert.deepEqual(
  assessed.map((r) => r.flags),
  [["conflict", "unknownCurrency"], ["unknownCurrency", "invalid"], ["unknownCurrency"]],
);
assert.equal(assessed[2].field.value, 3e6);
assert.deepEqual(
  raw.map((f) => f.value),
  [1e6, 2e6, 1e6, null, 3e6],
);
console.log("Investing quality checks passed");
