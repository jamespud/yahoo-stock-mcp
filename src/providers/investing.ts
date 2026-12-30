import { isValidIsoDate } from "../validation.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { canonicalizeRatio } from "./ratios.js";
import { scaleProviderDecimal } from "../storage/values.js";
import { investingStatementUnit } from "./financial-units.js";
import { investingFetch, isCloudflareBlock } from "./investing-transport.js";
import type { AnalystForecast, Dividend, EarningsRecord, FinancialField, Holder, RatioValue } from "./types.js";

const GQL_URL = "https://gql.api.investing.com/graphql";

export function isInvestingCloudflareChallenge(status: number, text: string): boolean {
  return isCloudflareBlock(status, text);
}

export function formatInvestingHttpError(scope: string, status: number, text: string): string {
  if (isInvestingCloudflareChallenge(status, text)) {
    return `investing ${scope} HTTP 403: Cloudflare challenge blocked the request`;
  }
  const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 300);
  return excerpt
    ? `investing ${scope} HTTP ${status}: ${excerpt}`
    : `investing ${scope} HTTP ${status}`;
}

/** Whether an Investing failure represents upstream/network availability rather than a data contract failure. */
export function isInvestingAvailabilityError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;

  const code = (err as NodeJS.ErrnoException).code;
  if (
    code != null &&
    ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"].includes(code)
  ) {
    return true;
  }

  const message = err.message;
  if (/^investing \S+ HTTP 403: Cloudflare challenge blocked the request$/i.test(message)) return true;
  if (/^investing \S+ HTTP (?:429|5\d\d)(?::|$)/i.test(message)) return true;
  if (
    /investing transport: (?:TCP connect|proxy CONNECT|TLS handshake|request timed out)/i.test(message) ||
    /(?:getaddrinfo|socket hang up|network socket disconnected|connect ETIMEDOUT)/i.test(message)
  ) {
    return true;
  }

  return false;
}

export interface InvestingHttpResponse {
  status: number;
  text: string;
}

/**
 * Test-only seam: replaces the HTTP response for the Investing GraphQL endpoint.
 *
 * Only the response is substituted. Everything downstream — `parseGqlResponse`, the field
 * parsers, the unit conversions and every `save*` call — runs unchanged, so a test exercises the
 * real GraphQL parsing and persistence chain instead of a stubbed service.
 */
export type InvestingRequestHandler = (
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: string
) => Promise<InvestingHttpResponse>;

// Request-scoped rather than a mutable global: concurrent syncs cannot see each other's handler,
// and the handler disappears when the run() callback settles.
const requestHandler = new AsyncLocalStorage<InvestingRequestHandler>();

/** Run `fn` with a test request handler active. Production code never calls this. */
export function runWithInvestingRequestHandler<T>(handler: InvestingRequestHandler, fn: () => T): T {
  return requestHandler.run(handler, fn);
}

/** POST/GET the Investing GraphQL endpoint through the native TLS transport. */
async function investingRequest(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: string
): Promise<InvestingHttpResponse> {
  const injected = requestHandler.getStore();
  if (injected) return injected(method, url, headers, body);
  const res = await investingFetch(url, { method: method === "POST" ? "POST" : "GET", headers, body });
  return { status: res.status, text: res.text };
}

// ── GraphQL ─────────────────────────────────────────────────────

interface GqlResponse {
  data?: any;
  errors?: Array<{ message: string }>;
}

// Capture the JSON spelling before the rounded Number can become the source of truth.
const numericTokens = new WeakMap<object, string>();

function decimalToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const token = value.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(token)) return null;
  return token.replace(/^\+/, "").replace(/^(-?)\./, (match) => match === "." ? "0." : "-0.").replace(/\.(?=e|$)/i, "");
}

function statementDecimal(item: any, key: string): string | undefined {
  const token = typeof item?.value === "number" ? numericTokens.get(item) : decimalToken(item?.value);
  if (!token) return undefined;
  const unit = investingStatementUnit(key, item.name);
  try {
    const text = scaleProviderDecimal(token, unit === "money" || unit === "shares" ? 6 : 0);
    return Number.isFinite(Number(text)) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Turn a raw GraphQL HTTP response into data, surfacing transport and GraphQL-level errors. */
export function parseGqlResponse(status: number, text: string): any {
  if (status !== 200) throw new Error(formatInvestingHttpError("gql", status, text));
  let resp: GqlResponse;
  try {
    resp = JSON.parse(text, function (this: object, key, value, context?: { source?: string }) {
      if (key === "value" && typeof value === "number" && context?.source) numericTokens.set(this, context.source);
      return value;
    }) as GqlResponse;
  } catch {
    throw new Error(`investing gql: response was not JSON (${text.slice(0, 120)})`);
  }
  if (resp.errors?.length) {
    throw new Error(`investing gql: ${resp.errors.map((e) => e.message).join("; ")}`);
  }
  return resp.data;
}

export interface InvestingEvidence {
  queries: string[];
  responses: string[];
}

async function gql(query: string, evidence?: InvestingEvidence): Promise<any> {
  const { status, text } = await investingRequest(
    "POST",
    GQL_URL,
    { "content-type": "application/json", accept: "application/json" },
    JSON.stringify({ query, variables: {} })
  );
  const data = parseGqlResponse(status, text);
  if (evidence) {
    evidence.queries.push(query);
    evidence.responses.push(text);
  }
  return data;
}

export interface InvestingIdentity {
  investingId: number;
  name: string | null;
  ticker: string | null;
  exchange: string | null;
}

export async function resolveInvestingSymbol(symbol: string, evidence?: InvestingEvidence): Promise<InvestingIdentity> {
  const q = `{ investingAsset(id: ${JSON.stringify(symbol)}, idType: ALIAS) { name ticker exchange } }`;
  const d = await gql(q, evidence);
  const a = d?.investingAsset;
  validateTicker(a?.ticker, symbol);
  const id = await investingIdForTicker(a.ticker, evidence);
  return { investingId: id, name: a.name ?? null, ticker: a.ticker, exchange: a.exchange ?? null };
}

function validateTicker(ticker: unknown, symbol: string) {
  if (!ticker) throw new Error(`investing: symbol not found: ${symbol}`);
  // Class shares may use different separators, e.g. BRK-B and BRK.B.
  const normalize = (s: string) => s.toUpperCase().replaceAll("-", ".");
  if (typeof ticker !== "string" || normalize(ticker) !== normalize(symbol))
    throw new Error("investing: alias resolved to a different ticker for " + symbol);
}

async function investingIdForTicker(ticker: string, evidence?: InvestingEvidence): Promise<number> {
  const q = `{ investingAsset(id: ${JSON.stringify(ticker)}, idType: ALIAS) { investingID } }`;
  const d = await gql(q, evidence);
  return parseInvestingId(d?.investingAsset?.investingID, ticker);
}

function parseInvestingId(id: unknown, ticker: string) {
  if (typeof id !== "number" && typeof id !== "string") throw Error("investing: invalid investingID");
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw new Error(`investing: no investingID for ${ticker}`);
  return Number(id);
}

const quoteFields = "marketData { latestPrice { value date } high52Week { value date } low52Week { value date } }";

function quoteTime(date: unknown) {
  if (typeof date !== "string" || !isValidIsoDate(date.slice(0, 10)) || !/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/.test(date)) return null;
  return Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : null;
}

export async function fetchInvestingQuote(symbol: string, evidence?: InvestingEvidence) {
  const query = `{ investingAsset(id: ${JSON.stringify(symbol)}, idType: ALIAS) {
    name ticker exchange investingID ${quoteFields}
  } }`;
  const a = (await gql(query, evidence))?.investingAsset;
  validateTicker(a?.ticker, symbol);
  const investingId = parseInvestingId(a.investingID, symbol);
  const md = a.marketData;
  const latestPriceAt = quoteTime(md?.latestPrice?.date);
  if (!latestPriceAt || !Number.isFinite(md?.latestPrice?.value))
    throw Error("investing: missing or invalid timestamped price for " + symbol);
  return {
    identity: { investingId, name: a.name ?? null, ticker: a.ticker, exchange: a.exchange ?? null },
    latestPrice: md.latestPrice.value as number,
    latestPriceAt,
    high52Week: Number.isFinite(md.high52Week?.value) ? md.high52Week.value : null,
    low52Week: Number.isFinite(md.low52Week?.value) ? md.low52Week.value : null,
    high52WeekAt: quoteTime(md.high52Week?.date),
    low52WeekAt: quoteTime(md.low52Week?.date),
  };
}

// field subsets for financial statements / ratios
const INCOME_FIELDS = [
  "total_revenues_standard", "cost_of_revenues", "gross_profit", "operating_income",
  "ebitda", "ebit", "net_income", "net_income_to_company", "income_tax_expense",
  "r_and_d_expenses", "selling_general_and_admin_expenses_summary_subtotal",
  "diluted_eps_continuing_operations", "basic_eps_continuing_operations",
  "dividend_per_share", "basic_weighted_average_shares_outstanding",
  "diluted_weighted_average_shares_outstanding", "gross_profit_margin",
  "ebit_margin_percent", "net_income_margin", "total_revenues_growth_standard",
  "net_income_growth", "operating_income_growth",
];
const BALANCE_FIELDS = [
  "cash_and_equivalents", "short_term_investments", "total_receivables", "inventory",
  "total_current_assets", "net_property_plant_and_equipment", "intangible_assets",
  "goodwill", "total_assets", "accounts_payable_total", "total_current_liabilities",
  "long_term_debt", "total_liabilities_standard_utility_template",
  "common_stock_apic", "retained_earnings", "treasury_stock", "total_assets_growth",
];
const CASHFLOW_FIELDS = [
  "cash_from_operations", "net_income_cf", "depreciation_amortization_total_cf",
  "cash_from_investing", "capital_expenditure", "cash_acquisitions",
  "cash_from_financing", "total_debt_issued", "total_debt_repaid",
  "repurchase_of_common_stock", "common_preferred_stock_dividends_paid",
  "net_change_in_cash", "levered_free_cash_flow", "free_cash_flow_yield",
  "beginning_cash_balance", "cash_and_equivalents",
];
const RATIO_FIELDS = [
  "pe_ratio_ttm", "price_to_sales_ttm", "price_to_cash_flow_mrq",
  "price_to_free_cash_flow_ttm", "price_to_book_mrq", "gross_margin_ttm",
  "operating_margin_ttm", "pretax_margin_ttm", "net_profit_margin_ttm",
  "basic_eps_ann", "diluted_eps_ann", "book_value_share_mrq",
  "return_on_equity_ttm", "return_on_assets_ttm", "return_on_investment_ttm",
  "five_year_eps_growth_5ya", "five_year_sales_growth_5ya", "quick_ratio_mrq",
  "current_ratio_mrq", "lt_debt_to_equity_mrq", "total_debt_to_equity_mrq",
  "asset_turnover_ttm", "inventory_turnover_ttm", "dividend_yield_ann",
  "dividend_growth_rate_ann", "payout_ratio_ttm", "beta",
];

const stmtSel = (fields: string[]) => fields.map((f) => `${f} { value name }`).join(" ");

export interface InvestingSnapshot {
  /** Survives JSON serialization, where NaN/Infinity would otherwise become legitimate nulls. */
  invalidNumericFields?: string[];
  identity: InvestingIdentity;
  latestPrice: number | null;
  latestPriceAt?: string | null;
  high52Week: number | null;
  low52Week: number | null;
  financials: FinancialField[];
  ratios: RatioValue[];
  dividends: Dividend[];
  dividendSummary: {
    yield: number | null; payoutRatio: number | null; annualizedPayout: number | null;
    fiveYearGrowth: number | null; nextDividendDate: string | null;
  };
  forecast: AnalystForecast | null;
  profile: {
    businessSummary: string | null; employees: number | null; sector: string | null;
    industry: string | null; equityType: string | null; city: string | null;
    country: string | null; phone: string | null; web: string | null;
    streetAddress: string | null; zipCode: string | null;
    executives: Array<{ name: string; title: string; age: number | null }>;
  };
  holders: Holder[];
  institutionalHoldings: { percent: number | null; shares: number | null; value: number | null };
  earnings: EarningsRecord[];
  epsForecastHistory: Array<{ date: string; eps: number }>;
  nextEarningsDate: string | null;
}

export async function fetchInvestingSnapshot(symbol: string, evidence?: InvestingEvidence): Promise<InvestingSnapshot> {
  const identity = await resolveInvestingSymbol(symbol, evidence);
  const id = identity.investingId;

  const q = `{
    investingAsset(id: ${id}, idType: INVESTING) {
      ticker exchange
      ${quoteFields}
      financials {
        incomeStatement(periodType: Annual, reportsNum: 20) { company_name reports { period_end_date indicators { ${stmtSel(INCOME_FIELDS)} } } }
        incomeStatementQ: incomeStatement(periodType: Quarterly, reportsNum: 20) { reports { period_end_date indicators { ${stmtSel(INCOME_FIELDS)} } } }
        balanceSheet(periodType: Annual, reportsNum: 20) { reports { period_end_date indicators { ${stmtSel(BALANCE_FIELDS)} } } }
        cashFlow(periodType: Annual, reportsNum: 20) { reports { period_end_date indicators { ${stmtSel(CASHFLOW_FIELDS)} } } }
        balanceSheetQ: balanceSheet(periodType: Quarterly, reportsNum: 20) { reports { period_end_date indicators { ${stmtSel(BALANCE_FIELDS)} } } }
        cashFlowQ: cashFlow(periodType: Quarterly, reportsNum: 20) { reports { period_end_date indicators { ${stmtSel(CASHFLOW_FIELDS)} } } }
        ratios { indicators { ${RATIO_FIELDS.map((f) => `${f} { value }`).join(" ")} } }
      }
      dividends {
        summary { dividend_yield payout_ratio annualized_payout five_year_dividend_growth next_dividend_date }
        dividends(limit: 40) { data { div_date div_amount split_adj_div_amount pay_date ttm_dividend yield } }
      }
      forecasts { forecast { consensus_recommendation number_of_analysts_buy number_of_analysts_hold number_of_analysts_sell number_of_estimates target_price_consensus_high target_price_consensus_low target_price_consensus_mean } }
      analystTarget { price { mean { value date } low { value } high { value } } }
      companies {
        companyProfile(domainID: 1) { business_summary employees_number sector industry equity_type contact_information { city country phone web street_address zip_code } top_executives { professionals { name title age } } }
        owners(limit: 30) { owner_name shares_held percent_of_shares_outstanding percent_of_portfolio shares_changed total_value holding_date }
        percentOfSharesOutstanding { total_institutional_holdings { percent number_of_shares market_value } }
      }
      earnings2 {
        annualForecast(yearsBack: 10, yearsForward: 5) { periods { report_year eps_actual eps_forecast revenue_actual revenue_forecast } }
        futureQuarterlyForecast { periods { report_month report_year eps_forecast revenue_forecast } }
        epsForecastHistory { next_release_date data { date eps_forecast } }
      }
    }
  }`;

  const d = await gql(q, evidence);
  const a = d?.investingAsset;
  if (!a) throw new Error(`investing: no asset data for ${symbol}`);

  if (a.ticker !== identity.ticker || (identity.exchange && a.exchange !== identity.exchange))
    throw new Error("investing: snapshot identity mismatch for " + symbol);
  const md = a.marketData ?? {};
  const invalidNumericFields: string[] = [];
  function numeric(value: unknown, field: string): number | null {
    if (value == null) return null;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (decimalToken(value) && Number.isFinite(Number(value))) return Number(value);
    invalidNumericFields.push(field);
    return null;
  }

  const financials: FinancialField[] = [];
  const stmt = (sec: any, type: "INCOME" | "BALANCE" | "CASHFLOW", periodType: "ANNUAL" | "QUARTERLY") => {
    for (const rep of sec?.reports ?? []) {
      // Keep incomplete observations for assessment, including missing dates.
      const date = typeof rep.period_end_date === "string" ? rep.period_end_date : "";
      const periodEnd = quoteTime(date) ? date.slice(0, 10) : date;
      for (const [k, v] of Object.entries(rep.indicators ?? {})) {
        const item = v as any;
        const valueText = statementDecimal(item, k);
        financials.push({
          statementType: type, periodType, periodEnd,
          fieldName: item?.name ?? k, providerKey: k, valueText, value: valueText === undefined ? null : Number(valueText),
          // The query supplies no reporting currency. Listing venue cannot establish it.
          currency: "UNKNOWN", source: "investing",
        });
      }
    }
  };
  stmt(a.financials?.incomeStatement, "INCOME", "ANNUAL");
  stmt(a.financials?.incomeStatementQ, "INCOME", "QUARTERLY");
  stmt(a.financials?.balanceSheet, "BALANCE", "ANNUAL");
  stmt(a.financials?.cashFlow, "CASHFLOW", "ANNUAL");
  stmt(a.financials?.balanceSheetQ, "BALANCE", "QUARTERLY");
  stmt(a.financials?.cashFlowQ, "CASHFLOW", "QUARTERLY");

  const ratios: RatioValue[] = [];
  const asOf = new Date().toISOString().slice(0, 10);
  for (const [metric, v] of Object.entries(a.financials?.ratios?.indicators ?? {})) {
    const item = v as any;
    const normalized = canonicalizeRatio(metric, numeric(item?.value, metric));
    ratios.push({ metric: normalized.metric, value: numeric(normalized.value, metric), asOf, source: "investing" });
  }

  const dividends: Dividend[] = [];
  for (const item of a.dividends?.dividends?.data ?? []) {
    const amount = numeric(item.div_amount, "div_amount");
    if (!item.div_date || amount == null) continue;
    const yieldFraction = numeric(item.yield, "yield");
    dividends.push({
      exDate: String(item.div_date ?? "").slice(0, 10),
      amount,
      splitAdjustedAmount: numeric(item.split_adj_div_amount, "split_adj_div_amount"),
      payDate: item.pay_date ? String(item.pay_date).slice(0, 10) : null,
      ttmDividend: numeric(item.ttm_dividend, "ttm_dividend"),
      yieldPct: yieldFraction == null ? null : numeric(yieldFraction * 100, "yieldPct"),
      source: "investing",
    });
  }
  const ds = a.dividends?.summary ?? {};
  const divDate = ds.next_dividend_date ? String(ds.next_dividend_date).slice(0, 10) : null;

  const fc = a.forecasts?.forecast ?? {};
  const at = a.analystTarget?.price ?? {};
  const forecast: AnalystForecast | null = fc.consensus_recommendation || fc.number_of_analysts_buy != null
    ? {
        asOf: new Date().toISOString().slice(0, 19).replace("T", " "),
        consensus: fc.consensus_recommendation ?? null,
        nBuy: numeric(fc.number_of_analysts_buy, "number_of_analysts_buy"),
        nHold: numeric(fc.number_of_analysts_hold, "number_of_analysts_hold"),
        nSell: numeric(fc.number_of_analysts_sell, "number_of_analysts_sell"),
        nEstimates: numeric(fc.number_of_estimates, "number_of_estimates"),
        targetHigh: numeric(at.high?.value ?? fc.target_price_consensus_high, "target_price_consensus_high"),
        targetLow: numeric(at.low?.value ?? fc.target_price_consensus_low, "target_price_consensus_low"),
        targetMean: numeric(at.mean?.value ?? fc.target_price_consensus_mean, "target_price_consensus_mean"),
        source: "investing",
      }
    : null;

  const cp = a.companies?.companyProfile ?? {};
  const execs: Array<{ name: string; title: string; age: number | null }> = [];
  for (const p of cp.top_executives?.professionals ?? []) {
    execs.push({ name: p.name ?? "", title: p.title ?? "", age: numeric(p.age, "age") });
  }

  const holders: Holder[] = [];
  for (const o of a.companies?.owners ?? []) {
    holders.push({
      holdingDate: String(o.holding_date ?? "").slice(0, 10),
      ownerName: o.owner_name ?? "",
      sharesHeld: numeric(o.shares_held, "shares_held"),
      percentOfShares: numeric(o.percent_of_shares_outstanding, "percent_of_shares_outstanding"),
      percentOfPortfolio: numeric(o.percent_of_portfolio, "percent_of_portfolio"),
      sharesChanged: numeric(o.shares_changed, "shares_changed"),
      totalValue: numeric(o.total_value, "total_value"),
      source: "investing",
    });
  }
  const inst = a.companies?.percentOfSharesOutstanding?.total_institutional_holdings ?? {};

  const earnings: EarningsRecord[] = [];
  for (const p of a.earnings2?.annualForecast?.periods ?? []) {
    earnings.push({
      periodType: "ANNUAL", reportYear: p.report_year, reportMonth: null,
      reportDate: null,
      epsActual: numeric(p.eps_actual, "eps_actual"),
      epsForecast: numeric(p.eps_forecast, "eps_forecast"),
      revenueActual: numeric(p.revenue_actual, "revenue_actual"),
      revenueForecast: numeric(p.revenue_forecast, "revenue_forecast"),
      source: "investing",
    });
  }
  for (const p of a.earnings2?.futureQuarterlyForecast?.periods ?? []) {
    earnings.push({
      periodType: "QUARTERLY", reportYear: p.report_year, reportMonth: p.report_month ?? null,
      reportDate: null,
      epsActual: null,
      epsForecast: numeric(p.eps_forecast, "eps_forecast"),
      revenueActual: null,
      revenueForecast: numeric(p.revenue_forecast, "revenue_forecast"),
      source: "investing",
    });
  }

  const epsHistory = (a.earnings2?.epsForecastHistory?.data ?? []).map((x: any) => ({
    date: String(x.date ?? "").slice(0, 10),
    eps: numeric(x.eps_forecast, "eps_forecast"),
  }));

  if (![md.latestPrice, md.high52Week, md.low52Week].some(v => Number.isFinite(v?.value))
      && !financials.some(f => Number.isFinite(f.value)) && !ratios.some(r => Number.isFinite(r.value))
      && !dividends.length && !earnings.length && !holders.length && !forecast) {
    throw new Error("investing: empty business snapshot for " + symbol);
  }
  return {
    invalidNumericFields,
    identity,
    latestPrice: numeric(md.latestPrice?.value, "latestPrice"),
    latestPriceAt: quoteTime(md.latestPrice?.date),
    high52Week: numeric(md.high52Week?.value, "high52Week"),
    low52Week: numeric(md.low52Week?.value, "low52Week"),
    financials,
    ratios,
    dividends,
    dividendSummary: {
      yield: numeric(ds.dividend_yield, "dividend_yield"),
      payoutRatio: numeric(ds.payout_ratio, "payout_ratio"),
      annualizedPayout: numeric(ds.annualized_payout, "annualized_payout"),
      fiveYearGrowth: numeric(ds.five_year_dividend_growth, "five_year_dividend_growth"),
      nextDividendDate: divDate,
    },
    forecast,
    profile: {
      businessSummary: cp.business_summary ?? null,
      employees: numeric(cp.employees_number, "employees_number"),
      sector: cp.sector ?? null,
      industry: cp.industry ?? null,
      equityType: cp.equity_type ?? null,
      city: cp.contact_information?.city ?? null,
      country: cp.contact_information?.country ?? null,
      phone: cp.contact_information?.phone ?? null,
      web: cp.contact_information?.web ?? null,
      streetAddress: cp.contact_information?.street_address ?? null,
      zipCode: cp.contact_information?.zip_code ?? null,
      executives: execs,
    },
    holders,
    institutionalHoldings: {
      percent: numeric(inst.percent, "percent"),
      shares: numeric(inst.number_of_shares, "number_of_shares"),
      value: numeric(inst.market_value, "market_value"),
    },
    earnings,
    epsForecastHistory: epsHistory.filter((x: any) => x.eps !== null),
    nextEarningsDate: a.earnings2?.epsForecastHistory?.next_release_date
      ? String(a.earnings2.epsForecastHistory.next_release_date).slice(0, 10)
      : null,
  };
}
