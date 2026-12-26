import type { SeriesPage } from "./yahoo-backfill.js";
import type { YahooObservation } from "../providers/yahoo-observations.js";
import { makeTask, matchesOptionRoot, type YahooTask, type Capture } from "../providers/yahoo-contracts.js";
import { YAHOO_EXTRA_PROBE_KEYS } from "../providers/yahoo-financial-catalog.js";
import { sqliteDatabase } from "../storage/sqlite.js";
import { readCaptureBody } from "../storage/yahoo-objects.js";

const extra = new Set<string>(YAHOO_EXTRA_PROBE_KEYS);
const revenueKeys = ["EQT07_12M", "annualTotalRevenue", "EQT07_3M", "quarterlyTotalRevenue"];

export function financialPage(task: YahooTask, page: SeriesPage, emptyResult = false) {
  const { keys: requested, missing } = page;
  // Mixed valid/unsupported batches may silently omit individual keys with HTTP 200.
  const children =
    requested.length > 1
      ? missing.map((key) =>
          makeTask({
            dataset: "statements",
            scopeKey: task.scopeKey,
            variant: task.variant.startsWith("history:") ? `${task.variant}:single:${key}` : `single:${key}`,
            parentKey: task.taskKey,
            request: { ...task.request, query: { ...task.request.query, type: key } },
          }),
        )
      : [];
  // Empty revenue retries depend on the security type. Mismatched rows
  // and malformed responses still fail the per-key check.
  const deferRevenue = emptyResult && !page.hasError && !page.history && revenueKeys.includes(requested[0]);
  const missingCore = requested.length === 1 && !deferRevenue && missing.some((k) => !extra.has(k));
  return { children, missingCore, empty: !page.observations.length, missing };
}

export async function revenueGap(runId: string, scopeKey: string) {
  const db = await sqliteDatabase();
  const quote = db
    .prepare(
      `SELECT t.status, t.terminal, c.id AS capture_id, c.http_status FROM yahoo_tasks t
       LEFT JOIN yahoo_captures c ON c.run_id=t.run_id AND c.task_key=t.task_key
       LEFT JOIN yahoo_capture_refs r ON r.run_id=c.run_id AND r.capture_id=c.id
       WHERE t.run_id=? AND t.dataset='quote' AND t.scope_key=?
       ORDER BY r.commit_index DESC LIMIT 1`,
    )
    .get(runId, scopeKey);
  // A retryable quote failure already blocks success. Resume can still establish a fund.
  if (quote?.terminal === "transport-rejected" || quote?.http_status === 0) return null;
  const symbol = scopeKey.slice(7).toUpperCase();
  const quoteText = quote?.http_status === 200 && quote.status === "complete"
    ? (await readCaptureBody(db, runId, String(quote.capture_id))).toString("utf8") : "";
  const quoteType = readJson(quoteText)?.quoteResponse?.result?.[0]?.quoteType;
  if (typeof quoteType === "string" &&
      ["ETF", "MUTUALFUND", "INDEX", "CURRENCY", "CRYPTOCURRENCY", "FUTURE", "OPTION"].includes(quoteType.trim().toUpperCase()))
    return null;
  // Only validated, current observations can establish revenue.
  if (
    !quoteType &&
    !db
      .prepare(
        `SELECT 1 FROM yahoo_captures
    WHERE run_id=? AND scope_key=? AND dataset='statements' AND http_status=200
    AND variant NOT LIKE 'history:%' LIMIT 1`,
      )
      .get(runId, scopeKey)
  )
    return null;
  const blocked = new Set(
    db
      .prepare("SELECT series_key FROM yahoo_field_mappings WHERE run_id=? AND ambiguous=1")
      .all(runId)
      .map((r: any) => r.series_key),
  );
  const saved: YahooObservation[] = db
    .prepare(
      `SELECT series_key AS key,period,as_of_date AS date,currency,basis,value
    FROM yahoo_observations WHERE run_id=? AND symbol=? AND is_backfill=0
    AND series_key IN (?,?,?,?)`,
    )
    .all(runId, symbol, ...revenueKeys);
  const periods = new Set<string>();
  const seen = new Map<string, YahooObservation>();
  for (const row of saved) {
    if (
      !revenueKeys.includes(row.key) ||
      blocked.has(row.key) ||
      !row.currency ||
      row.basis !== (row.key.startsWith("EQ") ? "restated" : "reported")
    )
      continue;
    const id = row.key + "/" + row.date;
    const prior = seen.get(id);
    if (prior && (prior.value !== row.value || prior.currency !== row.currency))
      return symbol + " missing revenue: conflicting observations for " + id;
    seen.set(id, row);
    periods.add(row.period);
  }
  const missing = ["12M", "3M"].filter((p) => !periods.has(p));
  return missing.length ? symbol + " missing revenue: " + missing.join(", ") : null;
}

export function readJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function validOptions(results: any, task: YahooTask, symbol: string): boolean {
  if (!Array.isArray(results) || results.length !== 1) return false;
  const [result] = results;
  if (String(result?.underlyingSymbol).toUpperCase() !== symbol || !Array.isArray(result?.options)) return false;
  if (result.quote?.symbol !== undefined && String(result.quote.symbol).toUpperCase() !== symbol) return false;
  const dates = result.expirationDates;
  if (
    !Array.isArray(dates) ||
    !dates.every((d: unknown) => Number.isSafeInteger(d) && Number(d) > 0 && Number(d) <= 8640000000000)
  )
    return false;
  const ids = new Set<string>();
  const actual = new Set<number>();
  for (const chain of result.options) {
    if (!dates.includes(chain?.expirationDate) || actual.has(chain.expirationDate)) return false;
    if (task.variant !== "root" && chain.expirationDate !== Number(task.request.query?.date)) return false;
    const dateCode = new Date(chain.expirationDate * 1000).toISOString().slice(2, 10).replaceAll("-", "");
    actual.add(chain.expirationDate);
    if (!Array.isArray(chain.calls) || !Array.isArray(chain.puts) || (!chain.calls.length && !chain.puts.length))
      return false;
    for (const [side, legs] of [
      ["C", chain.calls],
      ["P", chain.puts],
    ] as const) {
      for (const leg of legs) {
        const id = leg?.contractSymbol;
        if (typeof id !== "string" || !id.trim() || ids.has(id) || leg.expiration !== chain.expirationDate)
          return false;
        const parsed = /^(.+)(\d{6})([CP])(\d{8})$/.exec(id);
        if (!parsed || !matchesOptionRoot(symbol, parsed[1]) || parsed[2] !== dateCode || parsed[3] !== side) return false;
        // OCC encodes the strike in thousandths. Decode before comparing to avoid rounding the reported strike.
        if (!Number.isFinite(leg.strike) || leg.strike <= 0 || leg.strike !== Number(parsed[4]) / 1000) return false;
        ids.add(id);
      }
    }
  }
  return task.variant === "root" || actual.has(Number(task.request.query?.date));
}

export function isClosedDailyBar(meta: any, timestamp: number, fetchedAt: string): boolean {
  const observed = Date.parse(fetchedAt) / 1000;
  if (!Number.isFinite(observed) || timestamp > observed) return false;
  const session = meta.currentTradingPeriod?.regular;
  const offset = Number.isFinite(meta.gmtoffset) ? meta.gmtoffset : 0;
  const localDay = (time: number) => Math.floor((time + offset) / 86400);
  if (Number.isSafeInteger(session?.start) && Number.isSafeInteger(session.end) && session.end > session.start &&
      (localDay(timestamp) === localDay(session.start) || (timestamp >= session.start && timestamp < session.end))) {
    return observed >= session.end;
  }
  // Without a session close, do not promote the current trading day's bar.
  return localDay(timestamp) < localDay(observed);
}

export function chartWindowStatus(result: any, query: Record<string, unknown>, fetchedAt: string) {
  const times = result.timestamp;
  if (!Array.isArray(times) || !times.length) return "empty";
  const quote = result.indicators?.quote?.[0];
  const prices = quote?.close;
  if (!Array.isArray(prices) || prices.length !== times.length) return "malformed";
  const columns = [quote.open, quote.low, quote.high, quote.volume, result.indicators.adjclose?.[0]?.adjclose];
  if (columns.some(values => values != null && (!Array.isArray(values) || values.length !== times.length)))
    return "malformed";
  const start = Number(query.period1);
  const end = Number(query.period2);
  const skipped = new Set<number>();
  let valid = false;
  for (const [i, time] of times.entries()) {
    if (!Number.isSafeInteger(time) || !(time >= start && time < end)) continue;
    const volume = quote.volume?.[i];
    if ((prices[i] !== null && !Number.isFinite(prices[i])) ||
        columns.some(values => values != null && values[i] !== null && !Number.isFinite(values[i])) ||
        (volume != null && (!Number.isSafeInteger(volume) || volume < 0))) return "malformed";
    const high = quote.high?.[i], low = quote.low?.[i];
    if ((high != null && low != null && high < low) ||
        [quote.open?.[i], prices[i]].some(v => v != null && ((high != null && v > high) || (low != null && v < low)))) {
      if (query.interval !== "1d") return "malformed";
      skipped.add(i);
      continue;
    }
    if (prices[i] !== null && (query.interval !== "1d" || isClosedDailyBar(result.meta, time, fetchedAt))) valid = true;
  }
  if (!skipped.size) return valid ? "valid" : "empty";
  if (!valid) return "malformed";
  const dates = [...skipped].slice(0, 5).map(i => new Date(times[i] * 1000).toISOString().slice(0, 10));
  return { skipped, issue: `skipped ${skipped.size} malformed daily OHLC bars (${dates.join(", ")})` };
}

function hasBusinessValue(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "string") return !!value.trim();
  if (typeof value !== "object") return typeof value === "boolean" || Number.isFinite(value);
  return Object.entries(value).some(
    ([key, v]) =>
      !/^(meta|metadata|symbol|error|lang|status|ok|count|start|total|offset|timestamp|version|maxAge)$/i.test(
        key,
      ) && hasBusinessValue(v),
  );
}

export function businessError(task: YahooTask, capture: Capture, data = readJson(capture.bodyText)) {
  const symbol = task.scopeKey.slice(7).toUpperCase();
  const matches = (row: any) => typeof row?.symbol === "string" && row.symbol.toUpperCase() === symbol;
  const invalid = `empty, malformed or mismatched ${task.dataset} response for ${task.scopeKey} ${task.variant}`;
  const finance = data?.finance?.result;
  switch (task.dataset) {
    case "quote": {
      const result = data?.quoteResponse?.result?.[0];
      return matches(result) &&
        [result.regularMarketPrice, result.price, result.bid, result.ask].some(Number.isFinite)
        ? null
        : invalid;
    }
    case "summary": {
      const modules = data?.quoteSummary?.result?.[0];
      return modules &&
        Object.entries(modules).some(
          ([key, v]) => String(task.request.query?.modules).split(",").includes(key) && hasBusinessValue(v),
        ) &&
        (!modules.price?.symbol || matches(modules.price))
        ? null
        : invalid;
    }
    case "options":
      return validOptions(data?.optionChain?.result, task, symbol) ? null : invalid;
    case "chart": {
      const result = data?.chart?.result?.[0];
      const interval = task.request.query?.interval;
      const granularity = result?.meta?.dataGranularity;
      if (!matches(result?.meta) || !(granularity === interval || (interval === "60m" && granularity === "1h")))
        return invalid;
      const window = chartWindowStatus(result, task.request.query!, capture.fetchedAt);
      if (typeof window === "object") return window;
      return window === "malformed" ? invalid : window === "empty" ? "no in-window bars" : null;
    }
    case "calendar":
      return Array.isArray(finance?.[0]?.documents?.[0]?.rows ?? finance?.[0]?.rows) ? null : invalid;
    case "lookup":
      return Array.isArray(finance?.[0]?.documents) ? null : invalid;
    case "peers":
      return Array.isArray(finance?.[0]?.recommendedSymbols) ? null : invalid;
    case "insights":
      return matches(finance) && Object.keys(finance).length > 1 ? null : invalid;
    case "market":
      return data?.marketSummaryResponse?.result?.length || finance?.length || data?.finance?.marketTimes?.length
        ? null
        : invalid;
    case "taxonomy":
      return data?.data?.key === task.variant.slice(task.variant.indexOf(":") + 1) ? null : invalid;
    case "dynamic":
    case "extensions":
      if (!data)
        return capture.contentType.includes("csv") && capture.bodyText.trim().includes("\n") ? null : invalid;
      return hasBusinessValue(data) ? null : invalid;
    default:
      return null;
  }
}

// The retention boundary advances while the queue runs. Retain the original right
// edge and shrink just the expired prefix when Yahoo supplies its current limit.
export function narrowerChart(task: YahooTask, capture: Capture, nowMs: number): YahooTask | null {
  if (task.dataset !== "chart" || capture.status !== 422) return null;
  const days = Number(/within the last (\d+) days/i.exec(capture.bodyText)?.[1]);
  const query = task.request.query!;
  if (!days || task.variant.includes(":retained")) return null;
  const start = Math.max(Number(query.period1) + 1, Math.ceil(nowMs / 1000) - days * 86400 + 3);
  if (start >= Number(query.period2)) return null;
  return makeTask({
    ...task,
    variant: task.variant + ":retained",
    parentKey: task.taskKey,
    request: { ...task.request, query: { ...query, period1: start } },
  });
}
