import { seedCatalog } from "./yahoo-series.js";
import {
  makeTask,
  type CatalogEntry,
  type Manifest,
  type YahooRequestSpec,
  type YahooTask,
} from "./yahoo-contracts.js";
import {
  YAHOO_ALL_FINANCIAL_KEYS,
  YAHOO_EXTRA_PROBE_KEYS,
  YAHOO_SERIES_SPECS,
  YAHOO_SUMMARY_ALL_MODULES,
} from "./yahoo-financial-catalog.js";

export const CATALOG_VERSION = "2026-12-30.v6";

export const YAHOO_CHART_INTERVALS = [
  "1m", "2m", "5m", "15m", "30m", "60m", "90m", "1h", "1d", "5d", "1wk", "1mo", "3mo",
] as const;

export const YAHOO_LOOKUP_TYPES = [
  "equity", "mutualfund", "etf", "index", "currency", "future", "cryptocurrency",
] as const;

export const YAHOO_PREDEFINED_SCREENS = [
  "day_gainers", "day_losers", "most_actives", "small_cap_gainers", "aggressive_small_caps",
  "most_shorted_stocks", "all_cryptocurrencies_us", "top_mutual_funds", "top_etfs_us",
  "most_actives_etfs", "most_actives_options", "conservative_foreign_funds", "high_yield_bond", "solid_large_growth_funds",
  "growth_technology_stocks", "undervalued_growth_stocks", "undervalued_large_caps",
] as const;

export const YAHOO_SECTORS = [
  "technology", "financial-services", "healthcare", "consumer-cyclical", "consumer-defensive",
  "industrials", "basic-materials", "energy", "utilities", "real-estate", "communication-services",
] as const;

export const YAHOO_DISCOVERY_SEEDS = [
  "https://finance.yahoo.com/",
  "https://finance.yahoo.com/markets/",
  "https://finance.yahoo.com/screener/",
  "https://finance.yahoo.com/quote/{symbol}/",
  "https://finance.yahoo.com/quote/{symbol}/financials/",
  "https://finance.yahoo.com/quote/{symbol}/key-statistics/",
  "https://finance.yahoo.com/quote/{symbol}/analysis/",
  "https://finance.yahoo.com/quote/{symbol}/holders/",
  "https://finance.yahoo.com/quote/{symbol}/options/",
  "https://finance.yahoo.com/quote/{symbol}/chart/",
  "https://finance.yahoo.com/quote/{symbol}/balance-sheet/",
  "https://finance.yahoo.com/quote/{symbol}/cash-flow/",
  "https://finance.yahoo.com/quote/{symbol}/history/",
  "https://finance.yahoo.com/quote/{symbol}/insider-transactions/",
] as const;

export const YAHOO_CATALOG: readonly CatalogEntry[] = [
  { id: "quote", family: "quote", description: "Batch Yahoo quote endpoint", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["symbols"], readOnly: true },
  { id: "summary", family: "summary", description: "quoteSummary full module batches", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["symbol"], readOnly: true },
  { id: "statements", family: "statements", description: "fundamentals-timeseries exhaustive series batches", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["symbol"], readOnly: true },
  { id: "series", family: "statements", description: "Versioned template, valuation and shares series", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["symbol"], readOnly: true },
  { id: "chart", family: "chart", description: "chart OHLCV, adjusted prices, events and sessions", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["symbol"], readOnly: true },
  { id: "options", family: "options", description: "options root and every returned expiration", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["symbol"], readOnly: true },
  { id: "search", family: "search", description: "search quotes, news, lists and navigation", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["q"], readOnly: true },
  { id: "lookup", family: "lookup", description: "lookup across all seven symbol types", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["query", "type"], readOnly: true },
  { id: "research", family: "research", description: "related symbols and research insights", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["symbol"], readOnly: true },
  { id: "market", family: "market", description: "market summary, time, trending", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["region"], readOnly: true },
  { id: "taxonomy", family: "taxonomy", description: "sector and industry tree", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["id"], readOnly: true },
  { id: "screener", family: "screener", description: "predefined and custom screened universes", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["region"], readOnly: true },
  { id: "calendar", family: "calendar", description: "visualization earnings calendar (sp_earnings and legacy earnings)", hosts: ["query1.finance.yahoo.com"], requiredVariables: ["symbol|region"], readOnly: true },
  { id: "extensions", family: "extensions", description: "public extension probes such as download and legacy endpoints", hosts: ["query1.finance.yahoo.com", "finance.yahoo.com"], requiredVariables: ["symbol"], readOnly: true },
  { id: "discovery", family: "discovery", description: "official pages/scripts plus same-origin read-only response links", hosts: ["finance.yahoo.com", "s.yimg.com", "query1.finance.yahoo.com", "query2.finance.yahoo.com"], requiredVariables: ["manifest"], readOnly: true },
];

export const CATALOG_FLOOR_COUNTS = {
  coreFinancialSeries: YAHOO_SERIES_SPECS.length,
  extraProbeKeys: YAHOO_EXTRA_PROBE_KEYS.length,
  allFinancialKeys: YAHOO_ALL_FINANCIAL_KEYS.length,
  summaryModules: YAHOO_SUMMARY_ALL_MODULES.length,
  chartIntervals: YAHOO_CHART_INTERVALS.length,
} as const;


const INTRADAY_LOOKBACK_DAYS: Record<string, number> = {
  "1m": 30, "2m": 60, "5m": 60, "15m": 60, "30m": 60, "90m": 60, "60m": 730, "1h": 730,
};

export function chartWindows(interval: string, nowMs: number): Array<{ start: number; end: number }> {
  const nowSec = Math.floor(nowMs / 1000);
  const days = INTRADAY_LOOKBACK_DAYS[interval];
  if (!days) return [{ start: 0, end: nowSec }];
  if (interval === "60m" || interval === "1h") return [{ start: nowSec - days * 86400, end: nowSec }];
  const out: Array<{ start: number; end: number }> = [];
  let end = nowSec;
  const floor = nowSec - days * 86400;
  while (end > floor) {
    const start = Math.max(floor, end - 7 * 86400);
    out.push({ start, end });
    end = start;
  }
  return out;
}

function queryHost(path: string, query: YahooRequestSpec["query"], method: "GET" | "POST" = "GET", body?: unknown): YahooRequestSpec {
  return { host: "query1.finance.yahoo.com", method, path, query, body };
}

function encodedLength(path: string, query: Record<string, string | number | boolean | undefined>): number {
  const u = new URL(`https://query1.finance.yahoo.com${path}`);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) u.searchParams.set(k, String(v));
  return Buffer.byteLength(u.toString());
}

export function batchFinancialKeys(symbol: string, keys: readonly string[] = YAHOO_ALL_FINANCIAL_KEYS, nowMs = Date.now()) {
  const batches: string[][] = [];
  const path = `/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}`;
  let current: string[] = [];
  for (const key of keys) {
    const candidate = [...current, key];
    const len = encodedLength(path, { type: candidate.join(","), period1: 0, period2: Math.floor(nowMs / 1000) });
    if (current.length >= 55 || len > 6000) {
      if (current.length) batches.push(current);
      current = [key];
    } else {
      current = candidate;
    }
  }
  if (current.length) batches.push(current);
  return batches;
}

function splitByEncodedLength(query: Record<string, string>, path: string, max = 6000): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  let current = "";
  for (const part of query.modules.split(",")) {
    const next = current ? `${current},${part}` : part;
    if (encodedLength(path, { ...query, modules: next }) > max && current) {
      out.push({ ...query, modules: current });
      current = part;
    } else current = next;
  }
  if (current) out.push({ ...query, modules: current });
  return out;
}

function summaryTasks(symbol: string, lang: string, region: string): YahooTask[] {
  const path = `/v10/finance/quoteSummary/${encodeURIComponent(symbol)}`;
  const base = { formatted: "false", lang, region };
  const batches = splitByEncodedLength({ ...base, modules: YAHOO_SUMMARY_ALL_MODULES.join(",") }, path);
  return batches.map((q, i) => makeTask({
    dataset: "summary",
    scopeKey: `symbol:${symbol}`,
    variant: `modules:${i + 1}`,
    request: queryHost(path, q),
  }));
}

const standardSeries = new Set<string>(YAHOO_SERIES_SPECS.map(field => field.key));
function speculativeKey(key: string) {
  return /_(6|9)M$/.test(key) || (key.startsWith("trailing") && !standardSeries.has(key));
}

// Split requests up front. A retry or a history continuation must never
// downgrade a required key just because a speculative key shared its batch.
function financialBatches(symbol: string, keys: readonly string[], now: number) {
  return [false, true].flatMap(optional =>
    batchFinancialKeys(symbol, keys.filter(key => speculativeKey(key) === optional), now));
}

export function isDiagnostic(manifest: Manifest, dataset: string, variant: string, types?: unknown) {
  if (manifest.datasets?.length) return false;
  if (dataset === "dynamic" || (dataset === "extensions" && variant === "download")) return true;
  return (dataset === "series" || dataset === "statements") &&
    typeof types === "string" && types.split(",").every(speculativeKey);
}

function financialTasks(symbol: string, nowMs: number, strategy: Manifest["strategy"]): YahooTask[] {
  const path = `/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}`;
  const selected = strategy === "incremental" ? YAHOO_SERIES_SPECS.map(s=>s.key) : YAHOO_ALL_FINANCIAL_KEYS;
  return financialBatches(symbol, selected, nowMs).map((keys, i) => makeTask({
    dataset: "statements",
    scopeKey: `symbol:${symbol}`,
    variant: `series:${i + 1}`,
    request: queryHost(path, { type: keys.join(","), period1: 0, period2: Math.floor(nowMs / 1000) }),
  }));
}

export function seriesTasks(symbol: string, keys: string[], endMs: number, variant = "template", parentKey?: string) {
  const path = `/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}`;
  const regular = keys.filter(k => k !== "shares_out");
  const batches = financialBatches(symbol,regular,endMs);
  if (keys.includes("shares_out")) batches.push(["shares_out"]);
  return batches.map((batch,i) => makeTask({
    dataset: "series", scopeKey: "symbol:" + symbol, variant: variant + ":" + i, parentKey,
    // Even for history and retries the URL is constructed from this fixed route.
    request: queryHost(path, {
      type:batch.join(","), period1:0, period2:Math.floor(endMs/1000), merge:false,
    }),
  }));
}

function symbolTasks(symbol: string, manifest: Manifest, nowMs: number, marketOverride?: string): YahooTask[] {
  const out: YahooTask[] = [];
  const scope = `symbol:${symbol}`;
  const lang = manifest.lang ?? "en-US";
  const region = marketOverride?.toUpperCase() ?? manifest.regions?.[0]?.toUpperCase() ?? "US";
  out.push(makeTask({
    dataset: "quote", scopeKey: scope, variant: "quote",
    request: queryHost("/v7/finance/quote", { symbols: symbol, formatted: "false", lang, region }),
  }));
  out.push(...summaryTasks(symbol, lang, region));
  out.push(...financialTasks(symbol, nowMs, manifest.strategy));

  for (const interval of YAHOO_CHART_INTERVALS) {
    const intraday = interval !== "1d" && interval !== "5d" && interval !== "1wk" && interval !== "1mo" && interval !== "3mo";
    const sessions = intraday ? [false, true] : [false];
    for (const prePost of sessions) {
      const windows = chartWindows(interval, nowMs);
      for (let i = 0; i < windows.length; i++) {
        out.push(makeTask({
          dataset: "chart",
          scopeKey: scope,
          variant: `${interval}:${prePost ? "extended" : "regular"}:w${i + 1}`,
          request: queryHost(`/v8/finance/chart/${encodeURIComponent(symbol)}`, {
            interval,
            period1: windows[i].start,
            period2: windows[i].end,
            includePrePost: prePost ? "true" : "false",
            events: "div,splits,capitalGains",
            includeAdjustedClose: "true",
          }),
        }));
      }
    }
  }

  out.push(makeTask({
    dataset: "options", scopeKey: scope, variant: "root",
    request: queryHost(`/v7/finance/options/${encodeURIComponent(symbol)}`, { formatted: "false", lang, region }),
  }));
  out.push(makeTask({
    dataset: "search", scopeKey: scope, variant: "start:0",
    request: queryHost("/v1/finance/search", { q: symbol, quotesCount: 20, newsCount: 50, start: 0, lang, region }),
  }));
  for (const type of YAHOO_LOOKUP_TYPES) {
    out.push(makeTask({
      dataset: "lookup", scopeKey: scope, variant: `type:${type}`,
      request: queryHost("/v1/finance/lookup", { query: symbol, type, count: 100, lang, region }),
    }));
  }
  out.push(makeTask({
    dataset: "peers", scopeKey: scope, variant: "recommended",
    request: queryHost(`/v6/finance/recommendationsbysymbol/${encodeURIComponent(symbol)}`, { lang, region }),
  }));
  out.push(makeTask({
    dataset: "insights", scopeKey: scope, variant: "company",
    request: queryHost("/ws/insights/v1/finance/insights", { symbol, lang, region }),
  }));
  // The legacy feed has longer history on some tickers but can stop updating.
  for (const entityIdType of ["sp_earnings", "earnings"]) out.push(makeTask({
    dataset: "calendar", scopeKey: scope, variant: entityIdType + ":0",
    request: queryHost("/v1/finance/visualization", { lang, region }, "POST", {
      size: 50,
      offset: 0,
      sortField: "startdatetime",
      sortType: "DESC",
      entityIdType,
      includeFields: ["ticker", "companyshortname", "startdatetime", "epsestimate", "epsactual", "epssurprisepct", "eventname", "startdatetimetype", "intradaymarketcap"],
      query: { operator: "eq", operands: ["ticker", symbol] },
    }),
  }));
  if (manifest.streamSeconds && manifest.streamSeconds > 0) {
    out.push(makeTask({
      dataset: "stream",
      scopeKey: scope,
      variant: `window:${manifest.streamSeconds}s`,
      request: {
        host: "streamer.finance.yahoo.com",
        method: "GET",
        path: "/",
        query: { version: "2" },
        purpose: "stream",
      },
    }));
  }
  out.push(makeTask({
    dataset: "extensions", scopeKey: scope, variant: "download",
    request: queryHost(`/v7/finance/download/${encodeURIComponent(symbol)}`, {
      period1: 0, period2: Math.floor(nowMs / 1000), interval: "1d", events: "history", includeAdjustedClose: "true",
    }),
  }));
  return out;
}

function regionTasks(regionRaw: string, manifest: Manifest, nowMs: number, scopeOverride?: string): YahooTask[] {
  const region = regionRaw.toUpperCase();
  const lang = manifest.lang ?? "en-US";
  const scope = scopeOverride ?? `market:${region}:${lang}`;
  const out: YahooTask[] = [];
  out.push(makeTask({ dataset: "market", scopeKey: scope, variant: "summary", request: queryHost("/v6/finance/quote/marketSummary", { lang, region }) }));
  out.push(makeTask({ dataset: "market", scopeKey: scope, variant: "time", request: queryHost("/v6/finance/markettime", { market: region, lang, region }) }));
  out.push(makeTask({ dataset: "market", scopeKey: scope, variant: "trending", request: queryHost(`/v1/finance/trending/${encodeURIComponent(region)}`, { count: 50, lang, region }) }));
  for (const scrId of YAHOO_PREDEFINED_SCREENS) {
    out.push(makeTask({
      dataset: "screener", scopeKey: scope, variant: `predefined:${scrId}:0`,
      request: queryHost("/v1/finance/screener/predefined/saved", { scrIds: scrId, count: 250, start: 0, lang, region }),
    }));
  }
  out.push(makeTask({
    dataset: "screener", scopeKey: scope, variant: "custom:region:0",
    request: queryHost("/v1/finance/screener", { lang, region, formatted: "false" }, "POST", {
      size: 250,
      offset: 0,
      sortField: "ticker",
      sortType: "DESC",
      quoteType: "EQUITY",
      query: { operator: "and", operands: [{ operator: "eq", operands: ["region", region.toLowerCase()] }] },
      userId: "",
      userIdType: "guid",
    }),
  }));
  return out;
}

function taxonomyTasks(sectors: readonly string[], manifest: Manifest): YahooTask[] {
  const lang = manifest.lang ?? "en-US";
  const region = manifest.regions?.[0]?.toUpperCase() ?? "US";
  const scope = `market:${region}:${lang}`;
  return sectors.map((sector) => makeTask({
    dataset: "taxonomy",
    scopeKey: scope,
    variant: `sector:${sector}`,
    request: queryHost(`/v1/finance/sectors/${encodeURIComponent(sector)}`, { formatted: "false", lang, region }),
  }));
}

function discoveryTasks(symbol: string): YahooTask[] {
  const scope = `symbol:${symbol}`;
  const seeds = YAHOO_DISCOVERY_SEEDS.map((tpl) => tpl.replaceAll("{symbol}", encodeURIComponent(symbol)));
  return seeds.map((url, i) => {
    const u = new URL(url);
    return makeTask({
      dataset: "discovery-page",
      scopeKey: scope,
      variant: `seed:${i + 1}`,
      dynamic: false,
      request: {
        host: u.hostname,
        method: "GET",
        path: u.pathname,
        query: Object.fromEntries(u.searchParams.entries()),
        purpose: "discovery-page",
        persistBody: false,
      },
    });
  });
}


const datasetAliases = new Map<string, readonly string[]>([
  ["quotes", ["quote"]],
  ["financials", ["statements", "series"]],
  ["bars", ["chart"]],
  ["news", ["search"]],
  ["market", ["screener", "taxonomy"]],
  ["profile", ["summary"]],
  ["research", ["peers", "insights", "lookup", "extensions"]],
  ["discovery", ["discovery-page", "discovery-asset"]],
]);

export function datasetMatches(selector: string, dataset: string): boolean {
  const key = selector.trim().toLowerCase();
  return key === "all" || key === "archive" || key === dataset || !!datasetAliases.get(key)?.includes(dataset);
}

const seriesDatasets = ["series", "statements", "discovery-page", "discovery-asset"];

// Explicit selectors also constrain later member expansion. Without selectors
// a shallow universe can still drain financial work in a subsequent turn.
export function needsSeriesPlan(input: Manifest) {
  return !input.datasets?.length ||
    input.datasets.some(selector => seriesDatasets.some(dataset => datasetMatches(selector, dataset)));
}

export function usesSeriesCatalog(task: YahooTask) {
  return seriesDatasets.includes(task.dataset);
}

export function taskLayer(task: YahooTask): 0 | 1 | 2 | 3 | 4 {
  if (["market", "screener", "taxonomy", "probe"].includes(task.dataset)) return 0;
  if (["symbol-seed", "quote", "summary"].includes(task.dataset) ||
      (task.dataset === "chart" && task.request.query?.interval === "1d")) return 1;
  if (["series", "statements", "discovery-page", "discovery-asset", "dynamic"].includes(task.dataset)) return 2;
  return task.dataset === "stream" ? 4 : 3;
}

export function applyScopeFilters(tasks: YahooTask[], input: Manifest): YahooTask[] {
  const fromSec = input.from ? Math.floor(Date.parse(input.from) / 1000) : null;
  const toSec = input.to ? Math.floor(Date.parse(input.to) / 1000) : null;
  const filtered = tasks.filter(task => {
    if (input.depth !== undefined && taskLayer(task) > input.depth) return false;
    if (task.dataset === "symbol-seed") return true;
    if (task.scopeKey.startsWith("universe:") && task.dataset === "screener" && task.request.method === "POST") return true;
    return !input.datasets?.length || input.datasets.some(selector => datasetMatches(selector, task.dataset));
  });
  if (fromSec == null && toSec == null) return filtered;
  const out: YahooTask[] = [];
  for (const task of filtered) {
    const query = task.request.query;
    if (!query || (query.period1 === undefined && query.period2 === undefined)) {
      out.push(task);
      continue;
    }
    const period1 = Number(query.period1 ?? 0);
    const period2 = Number(query.period2 ?? Math.floor(Date.now() / 1000));
    const next1 = fromSec == null ? period1 : Math.max(period1, fromSec);
    const next2 = toSec == null ? period2 : Math.min(period2, toSec);
    if (!Number.isFinite(next1) || !Number.isFinite(next2) || next1 >= next2) continue;
    out.push(makeTask({
      dataset: task.dataset,
      scopeKey: task.scopeKey,
      variant: task.variant,
      parentKey: task.parentKey,
      dynamic: task.dynamic,
      request: { ...task.request, query: { ...query, period1: next1, period2: next2 } },
    }));
  }
  return out;
}

export function probeTasksForMarket(marketRaw: string, lang = "en-US", nowMs = Date.now()): YahooTask[] {
  const market = marketRaw.trim().toUpperCase();
  const scope = `probe:${market}`;
  const nowSec = Math.floor(nowMs / 1000);
  return [
    makeTask({ dataset: "probe", scopeKey: scope, variant: "market-summary", request: queryHost("/v6/finance/quote/marketSummary", { lang, region: market }) }),
    makeTask({ dataset: "probe", scopeKey: scope, variant: "market-time", request: queryHost("/v6/finance/markettime", { market, lang, region: market }) }),
    makeTask({ dataset: "probe", scopeKey: scope, variant: "screener-day-gainers", request: queryHost("/v1/finance/screener/predefined/saved", { scrIds: "day_gainers", count: 1, start: 0, lang, region: market }) }),
    makeTask({ dataset: "probe", scopeKey: scope, variant: "template-aapl", request: queryHost("/v10/finance/quoteSummary/AAPL", { modules: "price,assetProfile,financialData", formatted: "false", lang, region: market }) }),
    makeTask({ dataset: "probe", scopeKey: scope, variant: "chart-window-aapl", request: queryHost("/v8/finance/chart/AAPL", { interval: "1d", range: "5d" }) }),
    makeTask({ dataset: "probe", scopeKey: scope, variant: "known-value-aapl", request: queryHost("/ws/fundamentals-timeseries/v1/finance/timeseries/AAPL", { type: "EQT07_12M,shares_out", period1: 0, period2: nowSec }) }),
  ];
}

// A scheduled stock refresh needs the exchange's own session evidence
// even when the user only requested quotes. This is a regular billed task.
export function withTradingHours(tasks: YahooTask[], manifest: Manifest, now: number) {
  const region = manifest.universe?.[0] ?? manifest.regions?.[0];
  if (!region || tasks.some(t => t.dataset === "market" && t.variant === "time")) return tasks;
  if (manifest.depth === 0 || manifest.datasets?.every(d => d === "stream")) return tasks;
  const scope = manifest.universe?.length ? "universe:" + region.toUpperCase() : undefined;
  const clock = regionTasks(region, manifest, now, scope).find(t => t.dataset === "market" && t.variant === "time")!;
  return [clock, ...tasks];
}

export function buildCatalogTasks(input: Manifest, nowMs = Date.now(), seriesFor?: (symbol:string)=>string[], marketOverride?: string): YahooTask[] {
  const symbols = [...new Set((input.symbols ?? []).map((s) => s.trim()).filter(Boolean))];
  const regions = [...new Set((input.regions ?? []).map((r) => r.trim().toUpperCase()).filter(Boolean))];
  const tasks: YahooTask[] = [];
  const staticKeys = new Set(YAHOO_ALL_FINANCIAL_KEYS);
  const fallback = !seriesFor && symbols.length && needsSeriesPlan(input) ? [...seedCatalog(input.strategy).keys()] : [];
  for (const symbol of symbols) {
    tasks.push(...symbolTasks(symbol, input, nowMs, marketOverride));
    tasks.push(...seriesTasks(symbol, (seriesFor?.(symbol) ?? fallback).filter(k=>!staticKeys.has(k)), nowMs));
  }
  for (const region of regions) tasks.push(...regionTasks(region, input, nowMs));
  for (const market of [...new Set((input.probeMarkets ?? []).map((r) => r.trim().toUpperCase()).filter(Boolean))]) {
    tasks.push(...probeTasksForMarket(market, input.lang ?? "en-US", nowMs));
  }
  const universe = [...new Set((input.universe ?? []).map((r) => r.trim().toUpperCase()).filter(Boolean))];
  for (const region of universe) tasks.push(...regionTasks(region, input, nowMs, `universe:${region}`));
  const sectors = input.sectors?.length ? input.sectors : regions.length ? [...YAHOO_SECTORS] : [];
  const lang = input.lang ?? "en-US";
  for (const region of regions.length ? regions : ["US"]) {
    tasks.push(...taxonomyTasks(sectors, { ...input, regions: [region] }));
    const scopeKey = `market:${region}:${lang}`;
    for (const key of input.industries ?? []) {
      tasks.push(makeTask({
        dataset: "taxonomy", scopeKey, variant: `industry:${key}`,
        request: queryHost(`/v1/finance/industries/${encodeURIComponent(key)}`, { formatted: "false", lang, region }),
      }));
    }
    for (const scrId of input.screens ?? []) {
      tasks.push(makeTask({
        dataset: "screener", scopeKey, variant: `predefined:${scrId}:0`,
        request: queryHost("/v1/finance/screener/predefined/saved", { scrIds: scrId, count: 250, start: 0, lang, region }),
      }));
    }
    for (const q of input.queries ?? []) {
      tasks.push(makeTask({
        dataset: "search", scopeKey: `query:${region}:${lang}:${q}`, variant: "start:0",
        request: queryHost("/v1/finance/search", { q, quotesCount: 20, newsCount: 50, start: 0, lang, region }),
      }));
    }
  }
  if (input.includeDiscovery !== false) for (const symbol of symbols) tasks.push(...discoveryTasks(symbol));
  const seen = new Set<string>();
  return applyScopeFilters(tasks, input).filter((task) => {
    if (seen.has(task.taskKey)) return false;
    seen.add(task.taskKey);
    return true;
  });
}

export function describeCatalog(includeSeries = true) {
  return {
    version: CATALOG_VERSION,
    templateKeys: [...seedCatalog().keys()].filter(k => k.startsWith("EQ")).length,
    strategies: ["incremental","full","exhaustive"],
    floor: CATALOG_FLOOR_COUNTS,
    ...(includeSeries ? { series: YAHOO_SERIES_SPECS } : { seriesCount: YAHOO_SERIES_SPECS.length }),
    summaryModules: YAHOO_SUMMARY_ALL_MODULES,
    chartIntervals: YAHOO_CHART_INTERVALS,
    lookupTypes: YAHOO_LOOKUP_TYPES,
    predefinedScreens: YAHOO_PREDEFINED_SCREENS,
    sectors: YAHOO_SECTORS,
    entries: YAHOO_CATALOG,
  };
}
