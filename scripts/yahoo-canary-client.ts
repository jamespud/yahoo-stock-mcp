// Standalone read-only probes. These helpers are excluded from the runtime package.
import { httpJson } from "../src/providers/http.js";
import { buildCatalogTasks } from "../src/providers/yahoo-catalog.js";
import { makeTask } from "../src/providers/yahoo-contracts.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { expandYahooFundamentalTypes, parseYahooNews, parseYahooFundamentalsResponse,
  YAHOO_FUNDAMENTAL_TYPES, YAHOO_SUMMARY_MODULES } from "../src/providers/yahoo.js";
import type { Bar, FinancialField, IntradayBar, NewsItem } from "../src/providers/types.js";

const CHART_HOST = "https://query1.finance.yahoo.com";

// ── chart / bars ────────────────────────────────────────────────

const SECONDS_PER_POINT: Record<string, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "60m": 3600,
  "1d": 86400,
  "1wk": 7 * 86400,
  "1mo": 30 * 86400,
};

export async function fetchYahooBars(
  symbol: string,
  interval: "1d" | "1wk" | "1mo" | "60m" | "15m" | "5m" | "1m",
  from: string,
  to: string
): Promise<Bar[]> {
  const secPerPoint = SECONDS_PER_POINT[interval] ?? 86400;
  const start = Math.floor(new Date(from + "T00:00:00Z").getTime() / 1000);
  const end = Math.floor(new Date(to + "T23:59:59Z").getTime() / 1000);
  const out: Bar[] = [];
  let cur = start;
  const CHUNK = 1500;
  const endExclusive = end + 1;
  while (cur < endExclusive) {
    const chunkEnd = Math.min(cur + CHUNK * secPerPoint, endExclusive);
    const url = `${CHART_HOST}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&period1=${cur}&period2=${chunkEnd}&includePrePost=false`;
    const resp = await httpJson<any>(url);
    if (resp.chart?.error) throw new Error(`yahoo chart: ${resp.chart.error.description}`);
    const res = resp.chart?.result?.[0];
    if (res) {
      const q = res.indicators?.quote?.[0] ?? {};
      const adj = res.indicators?.adjclose?.[0]?.adjclose ?? [];
      for (let i = 0; i < (res.timestamp?.length ?? 0); i++) {
        const ts = Number(res.timestamp[i]);
        if (!(ts >= cur && ts < chunkEnd)) continue;
        if (q.close?.[i] == null) continue;
        out.push({
          date: new Date(ts * 1000).toISOString().slice(0, 10),
          open: q.open?.[i] ?? null,
          high: q.high?.[i] ?? null,
          low: q.low?.[i] ?? null,
          close: q.close[i] ?? null,
          adjClose: adj[i] ?? null,
          volume: q.volume?.[i] ?? null,
          source: "yahoo",
        });
      }
    }
    cur = chunkEnd;
  }
  // dedupe by date (keep last occurrence)
  const byDate = new Map<string, Bar>();
  for (const b of out) byDate.set(b.date, b);
  return [...byDate.values()];
}

const SUMMARY_MODULES = YAHOO_SUMMARY_MODULES.join(",");

export interface YahooSummary {
  raw: any;
  modules: Record<string, any>;
}

export async function fetchYahooSummary(symbol: string): Promise<YahooSummary> {
  const [base] = buildCatalogTasks({ symbols: [symbol], datasets: ["summary"] });
  const task = makeTask({
    ...base, request: { ...base.request, query: { ...base.request.query, modules: SUMMARY_MODULES } },
  });
  const capture = await new YahooCaptureTransport().capture(task);
  if (capture.error || capture.status !== 200) throw new Error(capture.error ?? "Yahoo HTTP " + capture.status);
  const resp = JSON.parse(capture.bodyText);
  const result = resp.quoteSummary?.result?.[0];
  if (resp.quoteSummary?.error || !result) {
    throw new Error(`yahoo quoteSummary: ${JSON.stringify(resp.quoteSummary?.error ?? "no result")}`);
  }
  return { raw: resp, modules: result };
}

export function buildYahooNewsUrl(symbol: string, count: number): string {
  const params = new URLSearchParams({ q: symbol, newsCount: String(Math.max(0, Math.floor(count))) });
  return `${CHART_HOST}/v1/finance/search?${params.toString()}`;
}

function requireYahooObservation(
  fields: FinancialField[],
  statementType: FinancialField["statementType"],
  periodType: FinancialField["periodType"],
  fieldName: string
): FinancialField {
  const latest = fields
    .filter((f) => f.statementType === statementType && f.periodType === periodType &&
      f.fieldName === fieldName && Number.isFinite(f.value))
    .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd))[0];
  if (!latest) throw new Error(`no ${periodType.toLowerCase()} ${fieldName} observations returned`);
  return latest;
}

export function requireYahooRevenue(fields: FinancialField[]) {
  return {
    annualRevenue: requireYahooObservation(fields, "INCOME", "ANNUAL", "Total Revenue"),
    quarterlyRevenue: requireYahooObservation(fields, "INCOME", "QUARTERLY", "Total Revenue"),
  };
}

export function requireYahooCoreStatements(fields: FinancialField[]) {
  return {
    ...requireYahooRevenue(fields),
    assets: requireYahooObservation(fields, "BALANCE", "ANNUAL", "Total Assets"),
    cashFlow: requireYahooObservation(fields, "CASHFLOW", "ANNUAL", "Operating Cash Flow"),
  };
}

export function buildYahooFundamentalsUrl(
  symbol: string,
  types: string[],
  nowMs = Date.now()
): string {
  const period2 = Math.floor(nowMs / 1000);
  const params = new URLSearchParams({
    type: expandYahooFundamentalTypes(types).join(","),
    period1: "0",
    period2: String(period2),
  });
  return `${CHART_HOST}/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}?${params.toString()}`;
}

export async function fetchYahooNews(symbol: string, count: number): Promise<NewsItem[]> {
  if (count <= 0) return [];
  const resp = await httpJson<any>(buildYahooNewsUrl(symbol, count));
  return parseYahooNews(resp, symbol, count);
}

export async function fetchYahooFundamentals(
  symbol: string,
  types: string[] = YAHOO_FUNDAMENTAL_TYPES
): Promise<FinancialField[]> {
  const url = buildYahooFundamentalsUrl(symbol, types);
  const resp = await httpJson<any>(url);
  const results = resp?.timeseries?.result;
  if (Array.isArray(results)) {
    resp.timeseries.result = results.filter((row:any) => row?.meta?.symbol == null ||
      (Array.isArray(row.meta.symbol) && row.meta.symbol.length === 1 &&
        String(row.meta.symbol[0]).toUpperCase() === symbol.toUpperCase()));
  }
  return parseYahooFundamentalsResponse(resp, types, Number(new URL(url).searchParams.get("period2")));
}

/** Intraday bars with full timestamps (1m/5m/15m/30m/60m), on-demand from Yahoo chart API. */
export async function fetchYahooIntradayBars(
  symbol: string,
  interval: "1m" | "5m" | "15m" | "30m" | "60m",
  from?: string,
  to?: string
): Promise<IntradayBar[]> {
  const day = 86400;
  const end = to
    ? Date.parse(to + "T00:00:00Z") / 1000 + day
    : Math.floor(Date.now() / 1000);
  const start = from ? Date.parse(from + "T00:00:00Z") / 1000 : end - 7 * day;
  const out = new Map<string, IntradayBar>();
  let cur = start;
  while (cur < end) {
    // Yahoo accepts eight days at 1m. Keep an entire sync in one request:
    // starting inside a trading session can zero the first volume. Longer
    // windows request a day of context but only consume the new slice.
    const lo = cur;
    const requestStart = Math.max(start, lo - day);
    const hi = Math.min(requestStart + 8 * day, end);
    const url = `${CHART_HOST}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&period1=${requestStart}&period2=${hi}&includePrePost=false`;
    const resp = await httpJson<any>(url);
    if (resp?.chart?.error) throw new Error(`yahoo chart: ${resp.chart.error.description}`);
    const res = Array.isArray(resp?.chart?.result) ? resp.chart.result[0] : null;
    if (!res || typeof res !== "object" || Array.isArray(res)) {
      throw new Error("yahoo chart: missing result");
    }
    const timestamps = res.timestamp ?? [];
    if (!Array.isArray(timestamps)) throw new Error("yahoo chart: invalid timestamps");
    const quotes = res.indicators?.quote;
    const q = Array.isArray(quotes) ? quotes[0] : null;
    if (timestamps.length && (!Array.isArray(q?.close) || q.close.length !== timestamps.length)) {
      throw new Error("yahoo chart: missing or misaligned quote close array");
    }
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      if (!Number.isSafeInteger(ts) || ts < lo || ts >= hi) continue;
      const close = q.close[i];
      if (close === null) continue;
      if (!Number.isFinite(close)) throw new Error("yahoo chart: invalid close value");
      const key = new Date(ts * 1000).toISOString().slice(0, 19) + "Z";
      out.set(key, {
        ts: key,
        open: q.open?.[i] ?? null,
        high: q.high?.[i] ?? null,
        low: q.low?.[i] ?? null,
        close,
        volume: q.volume?.[i] ?? null,
        source: "yahoo",
      });
    }
    cur = hi;
  }
  return [...out.values()].sort((a, b) => a.ts.localeCompare(b.ts));
}
