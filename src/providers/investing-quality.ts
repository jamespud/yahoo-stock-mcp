import { isValidIsoDate } from "../validation.js";
import { isDecimalString, scaleProviderDecimal } from "../storage/values.js";
import type { InvestingSnapshot } from "./investing.js";
import type { FinancialField } from "./types.js";

function exactValue(field: FinancialField): string | null {
  if (!Number.isFinite(field.value)) return null;
  if (field.valueText === undefined) return scaleProviderDecimal(String(field.value));
  if (!isDecimalString(field.valueText) || field.valueText.length > 10000 || Number(field.valueText) !== field.value)
    return null;
  return scaleProviderDecimal(field.valueText);
}

function invalid(field: FinancialField): boolean {
  return (
    field.source !== "investing" ||
    !["INCOME", "BALANCE", "CASHFLOW"].includes(field.statementType) ||
    !["ANNUAL", "QUARTERLY", "LTM"].includes(field.periodType) ||
    typeof field.periodEnd !== "string" ||
    !isValidIsoDate(field.periodEnd) ||
    typeof field.providerKey !== "string" ||
    !field.providerKey.trim() ||
    typeof field.fieldName !== "string" ||
    !field.fieldName.trim() ||
    !Number.isFinite(field.value)
  );
}

/** Assess a single asset's snapshot without changing its observation history. */
export function assessInvestingFinancials(fields: FinancialField[]): { field: FinancialField; flags: string[] }[] {
  const groups = new Map<string, FinancialField[]>();
  // Storage uses the display name, so two distinct keys could overwrite each other.
  const names = new Map<string, string>();
  const collisions = new Set<string>();
  for (const field of fields) {
    const period = [field.statementType, field.periodType, field.periodEnd];
    const key = JSON.stringify([...period, field.providerKey ?? field.fieldName]);
    const group = groups.get(key);
    if (group) group.push(field);
    else groups.set(key, [field]);

    const name = JSON.stringify([...period, field.fieldName]);
    const previous = names.get(name);
    if (previous && previous !== key) {
      collisions.add(previous);
      collisions.add(key);
    }
    names.set(name, key);
  }

  return Array.from(groups, ([key, group]) => {
    const first = group[0];
    const flags: string[] = [];
    const mixedCurrency = group.some((f) => f.currency !== first.currency);
    const values = group.map(exactValue);
    const mixedValues = new Set(values).size > 1;
    if (
      collisions.has(key) ||
      mixedCurrency ||
      mixedValues ||
      group.some(
        (f) => f.fieldName !== first.fieldName || (f.valueBasis ?? "unknown") !== (first.valueBasis ?? "unknown"),
      )
    )
      flags.push("conflict");
    if (group.some((f) => !/^[A-Z]{3}$/.test(f.currency) || f.currency === "XXX")) flags.push("unknownCurrency");
    if (values.includes(null) || group.some(invalid)) flags.push("invalid");

    // Never expose an arbitrary winner. Unknown currency alone still permits inspection.
    const field = { ...first };
    if (flags.includes("conflict") || flags.includes("invalid")) {
      field.value = null;
      delete field.valueText;
    }
    if (mixedCurrency || flags.includes("unknownCurrency")) field.currency = "UNKNOWN";
    return { field, flags };
  });
}

export function trustedInvestingFinancials(fields: FinancialField[]): FinancialField[] {
  return assessInvestingFinancials(fields)
    .filter((row) => !row.flags.length)
    .map((row) => row.field);
}

/** Run on the archived JSON before projection. Financial observations are assessed separately. */
export function validateInvestingSnapshot(snapshot: InvestingSnapshot): void {
  if (snapshot.invalidNumericFields !== undefined &&
      (!Array.isArray(snapshot.invalidNumericFields) || snapshot.invalidNumericFields.length)) {
    throw Error("investing: invalid numeric fields " + String(snapshot.invalidNumericFields));
  }
  function numbers<T extends object>(row: T, ...keys: (keyof T)[]) {
    for (const key of keys) {
      if (row[key] !== null && !Number.isFinite(row[key])) throw Error("investing: invalid numeric " + String(key));
    }
  }
  for (const e of snapshot.earnings) {
    if (e.periodType !== "ANNUAL" && e.periodType !== "QUARTERLY") throw Error("investing: invalid earnings period");
    if (!Number.isInteger(e.reportYear) || e.reportYear < 1000 || e.reportYear > 9999)
      throw Error("investing: invalid earnings reportYear");
    // Legacy annual rows may carry December. Projection always clears the annual month.
    if (e.periodType === "QUARTERLY" &&
        (e.reportMonth === null || !Number.isInteger(e.reportMonth) || e.reportMonth < 1 || e.reportMonth > 12))
      throw Error("investing: invalid quarterly reportMonth");
    numbers(e, "epsActual", "epsForecast", "revenueActual", "revenueForecast");
    if ([e.epsActual, e.epsForecast, e.revenueActual, e.revenueForecast].every((value) => value === null))
      throw Error("investing: empty earnings observation");
  }
  for (const item of snapshot.epsForecastHistory) {
    if (!Number.isFinite(item.eps)) throw Error("investing: invalid EPS history");
  }
  numbers(snapshot, "latestPrice", "high52Week", "low52Week");
  numbers(snapshot.dividendSummary, "yield", "payoutRatio", "annualizedPayout", "fiveYearGrowth");
  numbers(snapshot.institutionalHoldings, "percent", "shares", "value");
  numbers(snapshot.profile, "employees");
  for (const person of snapshot.profile.executives) numbers(person, "age");
  for (const r of snapshot.ratios) numbers(r, "value");
  for (const d of snapshot.dividends) {
    if (!Number.isFinite(d.amount)) throw Error("investing: invalid dividend amount");
    numbers(d, "ttmDividend", "yieldPct");
    if (d.splitAdjustedAmount !== undefined) numbers(d, "splitAdjustedAmount");
  }
  for (const h of snapshot.holders)
    numbers(h, "sharesHeld", "percentOfShares", "percentOfPortfolio", "sharesChanged", "totalValue");
  if (snapshot.forecast)
    numbers(snapshot.forecast, "nBuy", "nHold", "nSell", "nEstimates", "targetHigh", "targetLow", "targetMean");
}
