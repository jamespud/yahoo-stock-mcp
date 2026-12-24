/** A value's source basis is independent of the template's financial meaning. */
export interface YahooObservation {
  symbol: string;
  key: string;
  date: string;
  period: string;
  currency: string;
  basis: "restated" | "reported" | "shares";
  value: number;
  timestamp?: number;
}

export function observationKey(r: YahooObservation): string {
  // Yahoo can publish several distinct shares records at one instant.
  return JSON.stringify([
    r.symbol,
    r.key,
    r.date,
    r.period,
    r.currency,
    r.basis,
    r.timestamp,
    r.basis === "shares" ? r.value : null,
  ]);
}

function validDate(date: unknown): date is string {
  return (
    typeof date === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date
  );
}

export function matchesDataId(key: string, value: any): boolean {
  if (value?.dataIdV2 == null) return true;
  if (key.startsWith("EQ")) return value.dataIdV2 === key.split("_")[0];
  if (/^(annual|quarterly|trailing)TotalRevenue$/.test(key)) return value.dataIdV2 === "EQT07";
  return true;
}

export function seriesIdentity(row: any, symbol: string, key: string) {
  return (
    Array.isArray(row?.meta?.symbol) &&
    row.meta.symbol.length === 1 &&
    typeof row.meta.symbol[0] === "string" &&
    row.meta.symbol[0].toUpperCase() === symbol.toUpperCase() &&
    Array.isArray(row.meta.type) &&
    row.meta.type.includes(key)
  );
}

export function readObservations(
  symbol: string,
  results: unknown[],
  requested: string[],
  invalid?: Set<string>,
): YahooObservation[] {
  const out: YahooObservation[] = [];
  const allowed = new Set(requested);
  for (const row of results as any[]) {
    if (!Array.isArray(row?.meta?.type)) continue;
    for (const key of row.meta.type) {
      if (!allowed.has(key) || !seriesIdentity(row, symbol, key)) continue;
      if (row[key] == null) continue;
      if (!Array.isArray(row[key])) {
        invalid?.add(key);
        continue;
      }
      if (key === "shares_out") {
        if (!Array.isArray(row.timestamp) || row.timestamp.length !== row[key].length) continue;
        for (const [i, value] of row[key].entries()) {
          const timestamp = row.timestamp[i];
          if (
            !Number.isSafeInteger(timestamp) ||
            timestamp <= 0 ||
            timestamp > 253402300799 ||
            !Number.isFinite(value) ||
            value <= 0
          )
            continue;
          out.push({
            symbol,
            key,
            date: new Date(timestamp * 1000).toISOString().slice(0, 10),
            period: "point",
            currency: "",
            basis: "shares",
            value,
            timestamp,
          });
        }
        continue;
      }
      const eq = /^(EQ[A-Z0-9]+)_(\d+M|TTM)$/.exec(key);
      const period =
        eq?.[2] ??
        (key.startsWith("annual")
          ? "12M"
          : key.startsWith("quarterly")
            ? "3M"
            : key.startsWith("trailing")
              ? "TTM"
              : null);
      if (!period) continue;
      for (const v of row[key]) {
        if (v == null) continue;
        if (
          !validDate(v.asOfDate) ||
          (v.periodType === undefined && !eq ? period : v.periodType) !== period ||
          !matchesDataId(key, v)
        ) {
          invalid?.add(key);
          continue;
        }
        const currency = typeof v.currencyCode === "string" ? v.currencyCode.trim() : "";
        for (const basis of ["reported", "restated"] as const) {
          const value = v[basis + "Value"]?.raw;
          if (value != null && !Number.isFinite(value)) invalid?.add(key);
          if (Number.isFinite(value)) out.push({ symbol, key, date: v.asOfDate, period, currency, basis, value });
        }
      }
    }
  }
  return out;
}
