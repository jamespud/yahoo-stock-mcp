// Pure contract assertions shared by the live Yahoo canary and offline regressions.
import type { FinancialField, IntradayBar } from "../src/providers/types.js";

function knownBasis(field: FinancialField): boolean {
  return field.valueBasis === "reported" || field.valueBasis === "restated";
}

export function assertRevenueCoverage(fields: FinancialField[]): void {
  const problems: string[] = [];
  for (const [periodType, key] of [
    ["ANNUAL", "annualTotalRevenue"],
    ["QUARTERLY", "quarterlyTotalRevenue"],
  ] as const) {
    const candidates = fields.filter(
      (field) =>
        field.statementType === "INCOME" &&
        field.periodType === periodType &&
        field.fieldName === "Total Revenue"
    );
    if (candidates.length === 0) {
      problems.push(`missing ${key}`);
      continue;
    }
    if (!candidates.some((field) => field.value != null && Number.isFinite(field.value) && knownBasis(field))) {
      problems.push(`${key} has an invalid value or unknown value basis`);
    }
  }
  if (problems.length > 0) throw new Error(`Yahoo revenue coverage failed: ${problems.join("; ")}`);
}

function indexBars(bars: IntradayBar[], side: string): Map<string, IntradayBar> {
  const indexed = new Map<string, IntradayBar>();
  for (const bar of bars) {
    if (indexed.has(bar.ts)) throw new Error(`intraday parity duplicate timestamp ${bar.ts} in ${side}`);
    indexed.set(bar.ts, bar);
  }
  return indexed;
}

function sameOhlcv(reference: IntradayBar, actual: IntradayBar): boolean {
  return (
    reference.open === actual.open &&
    reference.high === actual.high &&
    reference.low === actual.low &&
    reference.close === actual.close &&
    reference.volume === actual.volume
  );
}

export function assertIntradayParity(reference: IntradayBar[], actual: IntradayBar[]): void {
  if (reference.length === 0 || actual.length === 0) {
    throw new Error(`intraday parity empty input: reference=${reference.length} actual=${actual.length}`);
  }
  const refByTs = indexBars(reference, "reference");
  const actualByTs = indexBars(actual, "actual");

  for (const ts of refByTs.keys()) {
    if (!actualByTs.has(ts)) {
      throw new Error(
        `intraday parity missing timestamp ${ts}: reference=${reference.length} actual=${actual.length}`
      );
    }
  }
  for (const ts of actualByTs.keys()) {
    if (!refByTs.has(ts)) {
      throw new Error(
        `intraday parity extra timestamp ${ts}: reference=${reference.length} actual=${actual.length}`
      );
    }
  }
  for (const [ts, expected] of refByTs) {
    const observed = actualByTs.get(ts)!;
    if (!sameOhlcv(expected, observed)) {
      throw new Error(
        `intraday parity OHLCV mismatch at ${ts}: reference=${JSON.stringify(expected)} ` +
          `actual=${JSON.stringify(observed)} referenceCount=${reference.length} actualCount=${actual.length}`
      );
    }
  }
}

export function assertNewsLimit(raw: unknown, limit: number): void {
  const news = raw && typeof raw === "object" ? (raw as { news?: unknown }).news : undefined;
  if (!Array.isArray(news)) throw new Error("Yahoo news response is missing the news array");
  if (!Number.isInteger(limit) || limit < 0) throw new Error(`invalid Yahoo newsCount limit ${String(limit)}`);
  if (news.length > limit) {
    throw new Error(`Yahoo newsCount=${limit} returned ${news.length} items`);
  }
}
