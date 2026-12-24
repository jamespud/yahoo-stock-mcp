import { matchesDataId } from "./yahoo-observations.js";
import { httpFetch, httpJson, httpText, HttpError } from "./http.js";
import { config } from "../config.js";
import { canonicalizeRatio } from "./ratios.js";
import { isValidIsoDate } from "../validation.js";
import type { AnalystAction, Bar, CompanyEvent, Dividend, EarningsTrendRow, FinancialField, FundHolder, Holder, HolderBreakdown, InsiderTransaction, IntradayBar, NewsItem, OptionChain, OptionQuote, RatioValue, RecommendationTrendRow, ShortInterest } from "./types.js";

const CHART_HOST = "https://query1.finance.yahoo.com";
const COOKIE_URL = "https://fc.yahoo.com/";
const CRUMB_URL = "https://query2.finance.yahoo.com/v1/test/getcrumb";
const CRUMB_TTL_MS = 25 * 60 * 1000;

interface CrumbCache {
  cookie: string;
  crumb: string;
  expiresAt: number;
}
let crumbCache: CrumbCache | null = null;

async function refreshCrumb(): Promise<CrumbCache> {
  const cookieRes = await httpFetch(COOKIE_URL, {
    headers: { "user-agent": config.userAgent },
    signal: AbortSignal.timeout(30000),
  });
  await cookieRes.text();
  if (cookieRes.status >= 500) throw new Error(`yahoo cookie HTTP ${cookieRes.status}`);
  const cookie = cookieRes.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  if (!cookie) throw new Error("yahoo: no cookies from fc.yahoo.com");

  const crumb = (await httpText(CRUMB_URL, { headers: { cookie } })).trim();
  if (!crumb) throw new Error("yahoo: empty crumb");
  crumbCache = { cookie, crumb, expiresAt: Date.now() + CRUMB_TTL_MS };
  return crumbCache;
}

async function auth(): Promise<CrumbCache> {
  if (crumbCache && Date.now() < crumbCache.expiresAt) return crumbCache;
  return refreshCrumb();
}

async function authedGet<T>(url: string, retry = true): Promise<T> {
  const c = await auth();
  try {
    return await httpJson<T>(url, { headers: { cookie: c.cookie } });
  } catch (err) {
    if (err instanceof HttpError && err.status === 401 && retry) {
      crumbCache = null;
      const c2 = await auth();
      const u = new URL(url);
      u.searchParams.set("crumb", c2.crumb);
      return httpJson<T>(u.toString(), { headers: { cookie: c2.cookie } });
    }
    throw err;
  }
}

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

// ── quoteSummary ────────────────────────────────────────────────

export const YAHOO_SUMMARY_MODULES = [
  "price",
  "summaryDetail",
  "defaultKeyStatistics",
  "financialData",
  "assetProfile",
  "quoteType",
  "calendarEvents",
  "earnings",
  "recommendationTrend",
  "earningsTrend",
  "institutionOwnership",
  "fundOwnership",
  "majorHoldersBreakdown",
  "insiderTransactions",
  "upgradeDowngradeHistory",
  "summaryProfile",
  "topHoldings",
] as const;

const SUMMARY_MODULES = YAHOO_SUMMARY_MODULES.join(",");

export interface YahooSummary {
  raw: any;
  modules: Record<string, any>;
}

export async function fetchYahooSummary(symbol: string): Promise<YahooSummary> {
  const c = await auth();
  const url = `${CHART_HOST}/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=${SUMMARY_MODULES}&crumb=${encodeURIComponent(c.crumb)}&formatted=false&lang=en-US&region=US`;
  const resp = await authedGet<any>(url);
  const result = resp.quoteSummary?.result?.[0];
  if (resp.quoteSummary?.error || !result) {
    throw new Error(`yahoo quoteSummary: ${JSON.stringify(resp.quoteSummary?.error ?? "no result")}`);
  }
  return { raw: resp, modules: result };
}

// ── options ─────────────────────────────────────────────────────

async function fetchYahooOptionChainRaw(symbol: string, dateUnix?: number): Promise<any> {
  const c = await auth();
  let url = `${CHART_HOST}/v7/finance/options/${encodeURIComponent(symbol)}?crumb=${encodeURIComponent(c.crumb)}&formatted=false&lang=en-US&region=US`;
  if (dateUnix) url += `&date=${dateUnix}`;
  const resp = await authedGet<any>(url);
  if (resp.optionChain?.error) {
    throw new Error(`yahoo options: ${JSON.stringify(resp.optionChain.error)}`);
  }
  const r = resp.optionChain?.result?.[0];
  if (!r) throw new Error(`yahoo options: no result for ${symbol}`);
  return r;
}

function toDateStr(unix: number): string {
  return new Date(unix * 1000).toISOString().slice(0, 10);
}

function parseOptionQuote(l: any, expiration: string, optionType: "CALL" | "PUT"): OptionQuote {
  return {
    contractSymbol: l.contractSymbol,
    expiration,
    optionType,
    strike: l.strike,
    lastPrice: l.lastPrice ?? null,
    change: l.change ?? null,
    percentChange: l.percentChange ?? null,
    bid: l.bid ?? null,
    ask: l.ask ?? null,
    bidSize: l.bidSize ?? null,
    askSize: l.askSize ?? null,
    volume: l.volume ?? null,
    openInterest: l.openInterest ?? null,
    impliedVol: l.impliedVolatility ?? null,
    inTheMoney: l.inTheMoney ?? null,
    lastTradeDate: l.lastTradeDate ? new Date(l.lastTradeDate * 1000).toISOString() : null,
    currency: l.currency ?? null,
  };
}

export async function fetchYahooOptions(symbol: string, dateUnix?: number): Promise<OptionQuote[]> {
  const r = await fetchYahooOptionChainRaw(symbol, dateUnix);
  const legs: OptionQuote[] = [];
  for (const g of r.options ?? []) {
    const expiration = toDateStr(g.expirationDate);
    for (const l of g.calls ?? []) legs.push(parseOptionQuote(l, expiration, "CALL"));
    for (const l of g.puts ?? []) legs.push(parseOptionQuote(l, expiration, "PUT"));
  }
  return legs;
}
/** Live options chain from Yahoo (on-demand, no DB): underlying quote, expirations, strikes and per-contract quotes. */
export async function fetchYahooOptionChain(symbol: string, dateUnix?: number): Promise<OptionChain> {
  const r = await fetchYahooOptionChainRaw(symbol, dateUnix);
  const q = r.quote ?? {};
  const legs: OptionQuote[] = [];
  for (const g of r.options ?? []) {
    const expiration = toDateStr(g.expirationDate);
    for (const l of g.calls ?? []) legs.push(parseOptionQuote(l, expiration, "CALL"));
    for (const l of g.puts ?? []) legs.push(parseOptionQuote(l, expiration, "PUT"));
  }
  return {
    symbol: r.underlyingSymbol ?? symbol,
    asOf: new Date().toISOString(),
    underlying: {
      price: q.regularMarketPrice ?? null,
      change: q.regularMarketChange ?? null,
      changePercent: q.regularMarketChangePercent ?? null,
      currency: q.currency ?? null,
      marketState: q.marketState ?? null,
    },
    expirations: (r.expirationDates ?? []).map((d: number) => toDateStr(d)),
    strikes: r.strikes ?? [],
    legs,
  };
}

// ── news / search ───────────────────────────────────────────────

export function buildYahooNewsUrl(symbol: string, count: number): string {
  const params = new URLSearchParams({ q: symbol, newsCount: String(Math.max(0, Math.floor(count))) });
  return `${CHART_HOST}/v1/finance/search?${params.toString()}`;
}

export async function fetchYahooNews(symbol: string, count: number): Promise<NewsItem[]> {
  if (count <= 0) return [];
  const resp = await httpJson<any>(buildYahooNewsUrl(symbol, count));
  if (!Array.isArray(resp?.news)) throw new Error("yahoo news: missing news array");
  const items: NewsItem[] = [];
  for (const n of resp.news.slice(0, count)) {
    if (typeof n?.title !== "string" || !n.title.trim()) {
      throw new Error("yahoo news: missing article title");
    }
    const time = n.providerPublishTime;
    if (time != null && (!Number.isSafeInteger(time) || time <= 0 || !Number.isFinite(new Date(time * 1000).getTime()))) {
      throw new Error("yahoo news: invalid publication time");
    }
    const key = [n.uuid, n.id].find((id) =>
      (typeof id === "string" && id.trim()) || Number.isSafeInteger(id)
    );
    if (key == null && time == null) throw new Error("yahoo news: missing article identity");
    items.push({
      id: key == null ? `${time}-${n.title}` : String(key).trim(),
      symbols: symbol,
      title: n.title,
      link: n.link ?? null,
      publisher: n.publisher ?? null,
      publishedAt: time != null ? new Date(time * 1000).toISOString().slice(0, 19).replace("T", " ") : null,
      type: n.type ?? null,
    });
  }
  return items;
}

// ── fundamentals time series (no auth) ──────────────────────────

const YAHOO_FINANCIAL_STATEMENT_BY_FIELD: Record<
  string,
  FinancialField["statementType"]
> = {
  TotalRevenue: "INCOME",
  NetIncome: "INCOME",
  GrossProfit: "INCOME",
  OperatingIncome: "INCOME",
  TotalAssets: "BALANCE",
  TotalLiabilities: "BALANCE",
  TotalLiabilitiesNetMinorityInterest: "BALANCE",
  StockholdersEquity: "BALANCE",
  OperatingCashFlow: "CASHFLOW",
  CapitalExpenditure: "CASHFLOW",
  FreeCashFlow: "CASHFLOW",
};

interface YahooRevenueSeries {
  periodType: FinancialField["periodType"];
  periodCode: "12M" | "3M" | "TTM";
  valueBasis: "reported" | "restated";
  supplemental?: boolean;
}

const YAHOO_REVENUE_SERIES: Record<string, YahooRevenueSeries> = {
  annualTotalRevenue: { periodType: "ANNUAL", periodCode: "12M", valueBasis: "reported" },
  quarterlyTotalRevenue: { periodType: "QUARTERLY", periodCode: "3M", valueBasis: "reported" },
  trailingTotalRevenue: { periodType: "LTM", periodCode: "TTM", valueBasis: "reported" },
  EQT07_12M: { periodType: "ANNUAL", periodCode: "12M", valueBasis: "restated" },
  EQT07_3M: { periodType: "QUARTERLY", periodCode: "3M", valueBasis: "restated" },
  EQT07_TTM: { periodType: "LTM", periodCode: "TTM", valueBasis: "restated" },
  // Yahoo's supplemental disclosure can differ from TotalRevenue even on the same basis.
  EQ2CG_12M: { periodType: "ANNUAL", periodCode: "12M", valueBasis: "restated", supplemental: true },
  EQ2CG_3M: { periodType: "QUARTERLY", periodCode: "3M", valueBasis: "restated", supplemental: true },
  EQ2CG_TTM: { periodType: "LTM", periodCode: "TTM", valueBasis: "restated", supplemental: true },
};

function expandYahooFundamentalTypes(types: string[]): string[] {
  const expanded = new Set(types);
  if (expanded.has("annualTotalRevenue")) expanded.add("EQT07_12M");
  if (expanded.has("quarterlyTotalRevenue")) expanded.add("EQT07_3M");
  if (expanded.has("trailingTotalRevenue")) expanded.add("EQT07_TTM");
  return [...expanded];
}

const YAHOO_INCOME_FIELDS: Record<string, string> = {
  EQ4P8: "Diluted EPS",
  EQBQ4: "Basic EPS",
  EQAFC: "Diluted Average Shares",
  EQEZO: "Basic Average Shares",
  EQNN0: "Dividend Per Share",
};

function incomeSeries(key: string) {
  const match = /^([A-Z0-9]+)_(12M|3M|TTM)$/.exec(key);
  if (!match || !YAHOO_INCOME_FIELDS[match[1]]) return null;
  const periodType: FinancialField["periodType"] =
    match[2] === "12M" ? "ANNUAL" : match[2] === "3M" ? "QUARTERLY" : "LTM";
  return { fieldName: YAHOO_INCOME_FIELDS[match[1]], periodType, periodCode: match[2] };
}

export function classifyYahooFinancialStatement(
  typeName: string
): FinancialField["statementType"] | null {
  if (YAHOO_REVENUE_SERIES[typeName] || incomeSeries(typeName)) return "INCOME";
  const field = typeName.replace(/^(annual|quarterly)/, "");
  return YAHOO_FINANCIAL_STATEMENT_BY_FIELD[field] ?? null;
}

function finiteRaw(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseYahooFundamentalsResponse(
  resp: any,
  types: string[],
  period2 = Math.floor(Date.now() / 1000)
): FinancialField[] {
  const requestedTypes = expandYahooFundamentalTypes(types);
  if (!requestedTypes.length) return [];

  const results = Array.isArray(resp?.timeseries?.result) ? resp.timeseries.result : [];
  const fields: FinancialField[] = [];
  const revenueGroups = new Map<string, { reported?: FinancialField; restated?: FinancialField }>();
  const seenRevenueSeries = new Map<string, FinancialField>();
  let requestedSeriesFound = 0;

  for (const result of results) {
    if (!result || typeof result !== "object") continue;

    for (const typeName of requestedTypes) {
      if (!Object.prototype.hasOwnProperty.call(result, typeName)) continue;
      requestedSeriesFound++;

      if (Array.isArray(result.meta?.type) && !result.meta.type.includes(typeName)) continue;
      const statementType = classifyYahooFinancialStatement(typeName);
      if (!statementType) continue;
      const items = Array.isArray(result[typeName]) ? result[typeName] : [];
      const revenue = YAHOO_REVENUE_SERIES[typeName];

      if (revenue) {
        for (const item of items) {
          if (!item || typeof item !== "object" || !isValidIsoDate(item.asOfDate)) continue;
          const timestamp = Date.parse(item.asOfDate) / 1000;
          if (timestamp < 0 || timestamp >= period2 || !matchesDataId(typeName, item)) continue;
          const raw = revenue.valueBasis === "restated"
            ? finiteRaw(item.restatedValue?.raw)
            : finiteRaw(item.reportedValue?.raw);
          if (raw == null) continue;

          const currency = typeof item.currencyCode === "string" ? item.currencyCode.trim() : "";
          if (!currency) continue;
          // Legacy keys encode the period and may omit it from the observation.
          const implicitPeriod = revenue.valueBasis === "reported" && item.periodType === undefined;
          if (!implicitPeriod && item.periodType !== revenue.periodCode) continue;

          const field: FinancialField = {
            statementType: "INCOME",
            periodType: revenue.periodType,
            periodEnd: item.asOfDate,
            fieldName: revenue.supplemental ? "Total Revenue As Reported Supplemental" : "Total Revenue",
            value: raw,
            currency,
            source: "yahoo",
            valueBasis: revenue.valueBasis,
          };
          const seriesKey = `${typeName}|${field.periodEnd}`;
          const prior = seenRevenueSeries.get(seriesKey);
          if (prior) {
            if (prior.value === field.value && prior.currency === field.currency) continue;
            throw new Error(`yahoo fundamentals conflicting ${typeName} observations for ${field.periodEnd}`);
          }
          seenRevenueSeries.set(seriesKey, field);

          const groupKey = `${field.fieldName}|${field.periodType}|${field.periodEnd}`;
          const group = revenueGroups.get(groupKey) ?? {};
          group[revenue.valueBasis] = field;
          revenueGroups.set(groupKey, group);
        }
        continue;
      }

      const series = incomeSeries(typeName);
      if (series) {
        for (const item of items) {
          if (!isValidIsoDate(item?.asOfDate) || (item.periodType != null && item.periodType !== series.periodCode)) continue;
          const restated = finiteRaw(item.restatedValue?.raw);
          const value = restated ?? finiteRaw(item.reportedValue?.raw);
          if (value == null) continue;
          fields.push({
            statementType, periodType: series.periodType, periodEnd: item.asOfDate,
            fieldName: series.fieldName, value, currency: item.currencyCode ?? "UNKNOWN",
            source: "yahoo", valueBasis: restated == null ? "reported" : "restated",
          });
        }
        continue;
      }

      const periodType: "ANNUAL" | "QUARTERLY" =
        typeName.startsWith("annual") ? "ANNUAL" : "QUARTERLY";
      const fieldName = humanizeField(typeName);

      for (const item of items) {
        if (!item?.asOfDate || item.reportedValue?.raw == null) continue;
        fields.push({
          statementType,
          periodType,
          periodEnd: item.asOfDate,
          fieldName,
          value: item.reportedValue.raw,
          currency: item.currencyCode ?? "USD",
          source: "yahoo",
        });
      }
    }
  }

  if (requestedSeriesFound === 0) {
    throw new Error(
      `yahoo fundamentals response contained no requested data series: ${requestedTypes.join(", ")}`
    );
  }

  for (const group of revenueGroups.values()) {
    fields.push(group.reported ?? group.restated!);
  }
  return fields;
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

const YAHOO_FUNDAMENTAL_TYPES = [
  "annualTotalRevenue", "annualNetIncome", "annualGrossProfit", "annualOperatingIncome",
  "annualTotalAssets", "annualTotalLiabilitiesNetMinorityInterest", "annualStockholdersEquity",
  "annualOperatingCashFlow", "annualCapitalExpenditure", "annualFreeCashFlow",
  "quarterlyTotalRevenue", "quarterlyNetIncome", "quarterlyTotalAssets",
];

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

function humanizeField(typeName: string): string {
  // annualTotalRevenue -> Total Revenue
  return typeName
    .replace(/^(annual|quarterly)/, "")
    .replace(/([A-Z])/g, " $1")
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
}

// ── quote / ratio extraction ────────────────────────────────────

/** Yahoo returns plain numbers with formatted=false, or {raw,fmt} objects otherwise. */
function num(v: any): number | null {
  if (v == null) return null;
  if (typeof v === "object") return v.raw ?? v.fmt ?? null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function extractRatiosFromSummary(modules: Record<string, any>, symbol: string, asOf: string): RatioValue[] {
  const out: RatioValue[] = [];
  const push = (metric: string, v: any) => {
    const value = num(v);
    if (value == null) return;
    const normalized = canonicalizeRatio(metric, value);
    out.push({ metric: normalized.metric, value: normalized.value, asOf, source: "yahoo" });
  };
  const dks = modules.defaultKeyStatistics ?? {};
  const fd = modules.financialData ?? {};
  const sd = modules.summaryDetail ?? {};
  const price = modules.price ?? {};
  const pairs: Array<[string, any]> = [
    ["market_cap", price.marketCap ?? dks.marketCap],
    ["enterprise_value", dks.enterpriseValue],
    ["trailing_pe", dks.trailingPE ?? sd.trailingPE],
    ["forward_pe", dks.forwardPE ?? sd.forwardPE],
    ["price_to_sales", dks.priceToSalesTrailing12Months ?? sd.priceToSalesTrailing12Months],
    ["price_to_book", dks.priceToBook],
    ["profit_margin", dks.profitMargins ?? fd.profitMargins],
    ["gross_margin", fd.grossMargins],
    ["operating_margin", fd.operatingMargins],
    ["return_on_equity", fd.returnOnEquity],
    ["return_on_assets", fd.returnOnAssets],
    ["dividend_yield", sd.dividendYield],
    ["payout_ratio", sd.payoutRatio ?? dks.payoutRatio],
    ["beta", dks.beta ?? fd.beta],
    ["52w_high", sd.fiftyTwoWeekHigh],
    ["52w_low", sd.fiftyTwoWeekLow],
    ["target_mean_price", fd.targetMeanPrice],
    ["target_high_price", fd.targetHighPrice],
    ["target_low_price", fd.targetLowPrice],
    ["recommendation_mean", fd.recommendationMean],
    ["number_of_analyst_opinions", fd.numberOfAnalystOpinions],
    ["shares_outstanding", dks.sharesOutstanding],
    ["float_shares", dks.floatShares],
    ["shares_short", dks.sharesShort],
    ["held_percent_insiders", dks.heldPercentInsiders],
    ["held_percent_institutions", dks.heldPercentInstitutions],
    ["total_cash", dks.totalCash ?? fd.totalCash],
    ["total_debt", dks.totalDebt ?? fd.totalDebt],
    ["free_cash_flow", fd.freeCashflow],
    ["operating_cash_flow", fd.operatingCashflow ?? fd.operatingCashflows],
    ["revenue_growth", fd.revenueGrowth],
    ["earnings_growth", fd.earningsGrowth],
    ["current_ratio", fd.currentRatio],
    ["quick_ratio", fd.quickRatio],
    ["debt_to_equity", fd.debtToEquity],
    ["eps_ttm", dks.trailingEps],
    ["total_revenue", fd.totalRevenue],
    ["gross_profit", fd.grossProfits],
    ["ebitda", fd.ebitda],
  ];
  for (const [m, v] of pairs) push(m, v);
  return out;
}

export function yahooNum(v: any): number | null {
  return num(v);
}

export function extractDividendsFromSummary(modules: Record<string, any>): Dividend[] {
  const sd = modules.summaryDetail ?? {};
  const dks = modules.defaultKeyStatistics ?? {};
  const lastDiv = num(sd.lastDividendValue ?? dks.lastDividendValue);
  const lastDate = num(sd.lastDividendDate ?? dks.lastDividendDate);
  if (lastDiv == null || lastDate == null) return [];

  const yieldRaw = num(sd.dividendYield);
  return [{
    exDate: new Date(lastDate * 1000).toISOString().slice(0, 10),
    amount: lastDiv,
    payDate: null,
    ttmDividend: num(sd.dividendRate ?? dks.dividendRate),
    yieldPct: yieldRaw != null ? yieldRaw * 100 : null,
    source: "yahoo",
  }];
}

// ── data-checklist extraction (quoteSummary modules) ───────────

function unixToDate(u: any): string | null {
  const raw = num(u);
  const n = Number(raw);
  if (raw == null || !Number.isFinite(n)) return null;
  const date = new Date(n * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

export function extractShortInterest(modules: Record<string, any>): ShortInterest | null {
  const dks = modules.defaultKeyStatistics ?? {};
  const sharesShort = num(dks.sharesShort);
  const shortDate = unixToDate(dks.dateShortInterest);
  if (sharesShort == null || shortDate == null) return null;
  return {
    asOf: shortDate,
    sharesShort,
    sharesShortPriorMonth: num(dks.sharesShortPriorMonth),
    shortRatio: num(dks.shortRatio),
    shortPercentOfFloat: num(dks.shortPercentOfFloat),
    sharesPercentSharesOut: num(dks.sharesPercentSharesOut),
    shortDate,
    source: "yahoo",
  };
}

export function extractInsiderTransactions(modules: Record<string, any>): InsiderTransaction[] {
  const out: InsiderTransaction[] = [];
  for (const t of modules.insiderTransactions?.transactions ?? []) {
    const d = unixToDate(t.startDate?.raw ?? t.startDate);
    if (!d) continue;
    out.push({
      transactionDate: d,
      insiderName: t.filerName ?? "",
      title: t.filerRelation ?? null,
      transactionText: t.transactionText ?? null,
      shares: num(t.shares),
      value: num(t.value),
      ownership: t.ownership ?? null,
      source: "yahoo",
    });
  }
  return out;
}

export function extractUpgradeDowngrades(modules: Record<string, any>): AnalystAction[] {
  const out: AnalystAction[] = [];
  for (const h of modules.upgradeDowngradeHistory?.history ?? []) {
    const d = h.epochGradeDate ? new Date(h.epochGradeDate * 1000).toISOString().slice(0, 10) : null;
    if (!d) continue;
    out.push({
      actionDate: d,
      firm: h.firm ?? null,
      fromGrade: h.fromGrade || null,
      toGrade: h.toGrade || null,
      actionType: h.action || null,
      priceTargetAction: h.priceTargetAction || null,
      currentPriceTarget: num(h.currentPriceTarget),
      priorPriceTarget: num(h.priorPriceTarget),
      source: "yahoo",
    });
  }
  return out;
}

export function extractCalendarEvents(modules: Record<string, any>): CompanyEvent[] {
  const out: CompanyEvent[] = [];
  const ce = modules.calendarEvents ?? {};
  const earn = ce.earnings ?? {};
  const earnDates: number[] = Array.isArray(earn.earningsDate) ? earn.earningsDate : [];
  const callDates: number[] = Array.isArray(earn.earningsCallDate) ? earn.earningsCallDate : [];
  const nextEarn = earnDates[0];
  if (nextEarn != null) {
    const d = new Date(nextEarn * 1000).toISOString().slice(0, 10);
    out.push({ eventType: "EARNINGS", eventDate: d, details: earn.isEarningsDateEstimate ? "estimate" : null, source: "yahoo" });
  }
  const nextCall = callDates[0];
  if (nextCall != null) {
    const d = new Date(nextCall * 1000).toISOString().slice(0, 10);
    out.push({ eventType: "EARNINGS_CALL", eventDate: d, details: null, source: "yahoo" });
  }
  if (ce.exDividendDate != null) {
    const d = new Date(ce.exDividendDate * 1000).toISOString().slice(0, 10);
    out.push({ eventType: "EX_DIVIDEND", eventDate: d, details: null, source: "yahoo" });
  }
  if (ce.dividendDate != null) {
    const d = new Date(ce.dividendDate * 1000).toISOString().slice(0, 10);
    out.push({ eventType: "DIVIDEND_PAY", eventDate: d, details: null, source: "yahoo" });
  }
  return out;
}

export function extractEarningsTrend(modules: Record<string, any>): EarningsTrendRow[] {
  const out: EarningsTrendRow[] = [];
  for (const t of modules.earningsTrend?.trend ?? []) {
    const endDate = String(t.endDate ?? "").slice(0, 10);
    if (!endDate) continue;
    const ee = t.earningsEstimate ?? {};
    const re = t.revenueEstimate ?? {};
    const et = t.epsTrend ?? {};
    const er = t.epsRevisions ?? {};
    out.push({
      periodEnd: endDate,
      periodLabel: t.period ?? "",
      epsEstimate: num(ee.avg),
      epsLow: num(ee.low),
      epsHigh: num(ee.high),
      epsGrowth: num(ee.growth),
      revenueEstimate: num(re.avg),
      revenueGrowth: num(re.growth),
      nAnalysts: num(ee.numberOfAnalysts),
      epsCurrent: num(et.current),
      eps7dAgo: num(et["7daysAgo"]),
      eps30dAgo: num(et["30daysAgo"]),
      eps60dAgo: num(et["60daysAgo"]),
      eps90dAgo: num(et["90daysAgo"]),
      up7d: num(er.upLast7days),
      up30d: num(er.upLast30days),
      down7d: num(er.downLast7Days ?? er.downLast7days),
      down30d: num(er.downLast30days),
      source: "yahoo",
    });
  }
  return out;
}

export function extractRecommendationTrend(modules: Record<string, any>): RecommendationTrendRow[] {
  const out: RecommendationTrendRow[] = [];
  for (const t of modules.recommendationTrend?.trend ?? []) {
    out.push({
      periodLabel: t.period ?? "",
      strongBuy: num(t.strongBuy),
      buy: num(t.buy),
      hold: num(t.hold),
      sell: num(t.sell),
      strongSell: num(t.strongSell),
      source: "yahoo",
    });
  }
  return out;
}

export function extractInstitutionalHolders(modules: Record<string, any>): Holder[] {
  const out: Holder[] = [];
  for (const o of modules.institutionOwnership?.ownershipList ?? []) {
    const holdingDate = unixToDate(o.reportDate?.raw ?? o.reportDate);
    if (!holdingDate || !o.organization) continue;
    const pctHeld = num(o.pctHeld);
    out.push({
      holdingDate,
      ownerName: o.organization,
      sharesHeld: num(o.position),
      percentOfShares: pctHeld != null ? pctHeld * 100 : null,
      percentOfPortfolio: null,
      sharesChanged: null,
      totalValue: num(o.value),
      source: "yahoo",
    });
  }
  return out;
}

export function extractFundHolders(modules: Record<string, any>): FundHolder[] {
  const out: FundHolder[] = [];
  for (const o of modules.fundOwnership?.ownershipList ?? []) {
    const d = unixToDate(o.reportDate?.raw ?? o.reportDate);
    if (!d) continue;
    const pct = num(o.pctHeld);
    out.push({
      holdingDate: d,
      ownerName: o.organization ?? "",
      pctHeld: pct != null ? pct * 100 : null,
      position: num(o.position),
      value: num(o.value),
      pctChange: num(o.pctChange) != null && num(o.pctChange) !== null ? (num(o.pctChange) as number) * 100 : null,
      source: "yahoo",
    });
  }
  return out;
}

export function extractHolderBreakdown(modules: Record<string, any>): HolderBreakdown | null {
  const mhb = modules.majorHoldersBreakdown ?? {};
  if (num(mhb.institutionsCount) == null && num(mhb.insidersPercentHeld) == null) return null;
  return {
    asOf: new Date().toISOString().slice(0, 10),
    insidersPercent: num(mhb.insidersPercentHeld) != null ? (num(mhb.insidersPercentHeld) as number) * 100 : null,
    institutionsPercent: num(mhb.institutionsPercentHeld) != null ? (num(mhb.institutionsPercentHeld) as number) * 100 : null,
    institutionsFloatPercent: num(mhb.institutionsFloatPercentHeld) != null ? (num(mhb.institutionsFloatPercentHeld) as number) * 100 : null,
    institutionsCount: num(mhb.institutionsCount),
    source: "yahoo",
  };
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

// ── sector data (ETF topHoldings) ──────────────────────────────

export interface SectorHolding {
  symbol: string;
  name: string | null;
  weight: number | null; // fraction (e.g. 0.1379 = 13.79%)
  source: string;
}

/** Extract top holdings (sector ETF constituents) from quoteSummary topHoldings module. */
export function extractTopHoldings(modules: Record<string, any>): SectorHolding[] {
  const out: SectorHolding[] = [];
  for (const h of modules.topHoldings?.holdings ?? []) {
    const symbol = h.symbol ?? h.yahooSymbol;
    if (!symbol) continue;
    out.push({
      symbol: String(symbol),
      name: h.holdingName ?? h.name ?? null,
      weight: num(h.holdingPercent ?? h.percentHeld ?? h.percentOfTotal),
      source: "yahoo",
    });
  }
  return out;
}