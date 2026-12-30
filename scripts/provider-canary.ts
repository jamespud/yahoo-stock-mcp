// Live provider contract canary. Intentionally uses real upstream network calls and no database.
import { buildCatalogTasks } from "../src/providers/yahoo-catalog.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { fetchInvestingSnapshot, isInvestingAvailabilityError } from "../src/providers/investing.js";
import { fetchYahooOptionChain, yahooNum } from "../src/providers/yahoo.js";
import { httpJson } from "../src/providers/http.js";
import {
  requireYahooCoreStatements,
  fetchYahooBars,
  fetchYahooFundamentals,
  fetchYahooIntradayBars,
  fetchYahooNews,
  fetchYahooSummary,
} from "./yahoo-canary-client.js";
import { assertIntradayParity, assertNewsLimit, assertRevenueCoverage } from "./yahoo-contracts.js";

const SYMBOL = "AAPL";
const CHART_HOST = "https://query1.finance.yahoo.com";
/** Money series arrive from Investing in millions; anything below this is still un-normalised. */
const ABSOLUTE_MONEY_FLOOR = 1_000_000_000;

const failures: string[] = [];
const degraded: string[] = [];

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function requireContract(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

function utcDateDaysAgo(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

const runDay = new Date();
const INTRADAY_END = Math.floor(
  Date.UTC(runDay.getUTCFullYear(), runDay.getUTCMonth(), runDay.getUTCDate()) / 1000
);
const INTRADAY_START = INTRADAY_END - 7 * 86400;
const dateFromSeconds = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
const INTRADAY_FROM = dateFromSeconds(INTRADAY_START);

function revenueDetail(fields: Awaited<ReturnType<typeof fetchYahooFundamentals>>): string {
  return (["ANNUAL", "QUARTERLY"] as const).map((periodType) => {
    const rows = fields.filter(
      (field) =>
        field.statementType === "INCOME" &&
        field.periodType === periodType &&
        field.fieldName === "Total Revenue"
    );
    const latest = rows.map((field) => field.periodEnd).sort().at(-1) ?? "none";
    const bases = [...new Set(rows.map((field) => field.valueBasis ?? "unknown"))].sort().join("+") || "none";
    return `${periodType.toLowerCase()}=count:${rows.length},latest:${latest},basis:${bases}`;
  }).join(" ");
}

async function independentIntradayReference(
  symbol: string,
  interval: "1m" | "5m",
  start: number,
  end: number
): Promise<Awaited<ReturnType<typeof fetchYahooIntradayBars>>> {
  const params = new URLSearchParams({
    interval,
    period1: String(start),
    period2: String(end),
    includePrePost: "false",
  });
  const raw = await httpJson<any>(
    `${CHART_HOST}/v8/finance/chart/${encodeURIComponent(symbol)}?${params.toString()}`
  );
  if (raw.chart?.error) throw new Error(`Yahoo reference chart error: ${raw.chart.error.description}`);
  const result = raw.chart?.result?.[0];
  if (!result) throw new Error("Yahoo reference chart is missing result");
  const timestamps = result.timestamp ?? [];
  if (!Array.isArray(timestamps)) throw new Error("Yahoo reference chart has invalid timestamps");
  const quote = result.indicators?.quote?.[0];
  if (timestamps.length > 0 && (!quote || typeof quote !== "object")) {
    throw new Error("Yahoo reference chart is missing quote");
  }
  const bars = [];
  for (let index = 0; index < timestamps.length; index++) {
    const ts = timestamps[index];
    const close = quote?.close?.[index];
    if (!Number.isSafeInteger(ts) || ts < start || ts >= end) continue;
    if (typeof close !== "number" || !Number.isFinite(close)) continue;
    bars.push({
      ts: new Date(ts * 1000).toISOString().slice(0, 19) + "Z",
      open: quote.open?.[index] ?? null,
      high: quote.high?.[index] ?? null,
      low: quote.low?.[index] ?? null,
      close,
      volume: quote.volume?.[index] ?? null,
      source: "yahoo",
    });
  }
  return bars;
}

async function check(name: string, run: () => Promise<string>): Promise<void> {
  try {
    const detail = await run();
    console.log(`✓ ${name}: ${detail}`);
  } catch (err) {
    const detail = message(err);
    failures.push(`${name}: ${detail}`);
    console.error(`✗ ${name}: ${detail}`);
  }
}

await check("yahoo.chart", async () => {
  const bars = await fetchYahooBars(SYMBOL, "1d", utcDateDaysAgo(14), utcDateDaysAgo(0));
  requireContract(bars.length > 0, "recent daily chart returned no bars");
  const latest = bars[bars.length - 1];
  requireContract(
    typeof latest.close === "number" && Number.isFinite(latest.close) && latest.close > 0,
    "latest daily bar has no finite positive close"
  );
  return `rows=${bars.length} latest=${latest.date} close=${latest.close}`;
});

await check("yahoo.quoteSummary", async () => {
  const summary = await fetchYahooSummary(SYMBOL);
  const priceModule = summary.modules.price ?? {};
  const financialData = summary.modules.financialData ?? {};
  const price = yahooNum(priceModule.regularMarketPrice);
  const operatingCashflow = yahooNum(financialData.operatingCashflow);

  requireContract(priceModule.symbol === SYMBOL, `unexpected symbol ${String(priceModule.symbol)}`);
  requireContract(
    price != null && Number.isFinite(price) && price > 0,
    "regularMarketPrice is missing or invalid"
  );
  requireContract(
    operatingCashflow != null && Number.isFinite(operatingCashflow),
    "financialData.operatingCashflow is missing or invalid"
  );

  return `price=${price} operatingCashflow=${operatingCashflow}`;
});

await check("yahoo.fundamentals", async () => {
  const fields = await fetchYahooFundamentals(SYMBOL);
  assertRevenueCoverage(fields);
  const { assets, cashFlow } = requireYahooCoreStatements(fields);
  const counts = {
    INCOME: fields.filter((field) => field.statementType === "INCOME").length,
    BALANCE: fields.filter((field) => field.statementType === "BALANCE").length,
    CASHFLOW: fields.filter((field) => field.statementType === "CASHFLOW").length,
  };

  requireContract(counts.INCOME > 0, "no INCOME observations returned");
  requireContract(counts.BALANCE > 0, "no BALANCE observations returned");
  requireContract(counts.CASHFLOW > 0, "no CASHFLOW observations returned");
  requireContract(
    fields.every((field) => typeof field.value === "number" && Number.isFinite(field.value)),
    "one or more fundamentals observations have a non-finite value"
  );
  requireContract(
    fields.some((field) => field.value !== 0),
    "all fundamentals observations are zero"
  );

  return `rows=${fields.length} INCOME=${counts.INCOME} BALANCE=${counts.BALANCE} CASHFLOW=${counts.CASHFLOW} ${revenueDetail(fields)} totalAssets=${assets.periodEnd} operatingCashFlow=${cashFlow.periodEnd}`;
});

for (const symbol of [SYMBOL, "0700.HK"]) {
  for (const interval of ["1m", "5m"] as const) {
    await check(`yahoo.intraday.${interval}.${symbol}`, async () => {
      const reference = await independentIntradayReference(symbol, interval, INTRADAY_START, INTRADAY_END);
      // Exercise the live sync window, comparing only the seven completed UTC days.
      const live = await fetchYahooIntradayBars(symbol, interval, INTRADAY_FROM);
      const actual = live.filter((bar) => Date.parse(bar.ts) < INTRADAY_END * 1000);
      assertIntradayParity(reference, actual);
      return `contract=pass reference=${reference.length} actual=${actual.length} live=${live.length} ` +
        `first=${actual[0].ts} last=${actual.at(-1)!.ts}`;
    });
  }
}

// Check the live AAPL series, not just the existence of calendar rows.
await check("yahoo.sp_earnings", async () => {
  const task = buildCatalogTasks({symbols:[SYMBOL],datasets:["calendar"]})
    .find(t => t.variant === "sp_earnings:0");
  requireContract(task, "missing current earnings calendar task");
  const capture = await new YahooCaptureTransport().capture(task);
  requireContract(capture.status === 200 && !capture.error, "calendar HTTP " + capture.status);
  const doc = JSON.parse(capture.bodyText).finance?.result?.[0]?.documents?.[0];
  const index = (field:string) => doc.columns.findIndex((c:any) => c.id === field);
  const dates = doc.rows.filter((r:any[]) => r[index("ticker")] === SYMBOL && r[index("epsactual")] != null)
    .map((r:any[]) => Date.parse(r[index("startdatetime")])).filter(Number.isFinite);
  const latest = Math.max(...dates);
  const age = (Date.now() - latest) / 86400000;
  requireContract(age >= -1 && age <= 150, "no recent AAPL earnings actual within 150 days");
  return "latestActual=" + new Date(latest).toISOString().slice(0,10);
});

await check("yahoo.options", async () => {
  const chain = await fetchYahooOptionChain(SYMBOL);
  requireContract(chain.expirations.length > 0, "options chain returned no expirations");
  requireContract(chain.legs.length > 0, "options chain returned no contracts");
  return `expirations=${chain.expirations.length} contracts=${chain.legs.length}`;
});

await check("yahoo.news", async () => {
  const news = await fetchYahooNews(SYMBOL, 3);
  requireContract(news.length <= 3, `fetchYahooNews returned ${news.length} items for newsCount=3`);
  const params = new URLSearchParams({ q: SYMBOL, newsCount: "3" });
  const raw = await httpJson<any>(`${CHART_HOST}/v1/finance/search?${params.toString()}`);
  assertNewsLimit(raw, 3);
  return `products=${news.length} raw=${raw.news.length} newsCount=3`;
});

// Investing availability is environment-dependent. Fetch/network access failures are DEGRADED,
// but once a snapshot is returned its schema and unit contracts hard-gate the canary.
async function checkInvestingSnapshot(): Promise<void> {
  let snapshot;
  try {
    snapshot = await fetchInvestingSnapshot(SYMBOL);
  } catch (err) {
    const detail = message(err);
    if (isInvestingAvailabilityError(err)) {
      degraded.push(`investing.snapshot: ${detail}`);
      console.warn(`⚠ investing.snapshot: DEGRADED — ${detail}`);
      return;
    }
    failures.push(`investing.snapshot: ${detail}`);
    console.error(`✗ investing.snapshot: ${detail}`);
    return;
  }

  try {
    requireContract(
      Number.isFinite(snapshot.identity.investingId) && snapshot.identity.investingId > 0,
      `investing identity has no numeric id (${String(snapshot.identity.investingId)})`
    );
    requireContract(snapshot.financials.length > 0, "snapshot returned no financial statements");
    requireContract(snapshot.ratios.length > 0, "snapshot returned no ratios");

    for (const statement of ["INCOME","BALANCE","CASHFLOW"]) {
      for (const period of ["ANNUAL","QUARTERLY"]) {
        const dates = new Set(snapshot.financials.filter(f => f.statementType === statement &&
          f.periodType === period && Number.isFinite(f.value)).map(f => f.periodEnd));
        requireContract(dates.size >= 12, "short AAPL " + period + " " + statement + " history");
      }
    }
    requireContract(
      snapshot.financials.every((field) => field.value == null || Number.isFinite(field.value)),
      "one or more statement rows have a non-finite value"
    );

    const annualIncome = snapshot.financials.filter(
      (field) => field.statementType === "INCOME" && field.periodType === "ANNUAL"
    );
    const revenue = annualIncome.find((field) => field.fieldName === "Total Revenues");
    requireContract(revenue != null, "no annual Total Revenues row");
    requireContract(
      typeof revenue.value === "number" && revenue.value > ABSOLUTE_MONEY_FLOOR,
      `Total Revenues is not normalised to absolute units: ${String(revenue.value)}`
    );

    const eps = annualIncome.find((field) => field.fieldName === "Basic EPS - Continuing Operations");
    requireContract(eps != null, "no annual Basic EPS row");
    requireContract(
      typeof eps.value === "number" && Math.abs(eps.value) < 1000,
      `Basic EPS looks scaled: ${String(eps.value)}`
    );

    const margin = annualIncome.find((field) => field.fieldName === "Gross Profit Margin %");
    requireContract(margin != null, "no annual Gross Profit Margin row");
    requireContract(
      typeof margin.value === "number" && Math.abs(margin.value) < 1000,
      `Gross Profit Margin looks scaled: ${String(margin.value)}`
    );

    console.log(
      `✓ investing.snapshot: id=${snapshot.identity.investingId} financials=${snapshot.financials.length} ` +
        `ratios=${snapshot.ratios.length} revenue=${revenue.value} eps=${eps.value} latest=${snapshot.latestPrice}`
    );
  } catch (err) {
    const detail = message(err);
    failures.push(`investing.snapshot.contract: ${detail}`);
    console.error(`✗ investing.snapshot.contract: ${detail}`);
  }
}

await checkInvestingSnapshot();

if (failures.length > 0) {
  console.error("\nLive provider canary: FAIL");
  for (const failure of failures) console.error(`- ${failure}`);
  for (const warning of degraded) console.warn(`- DEGRADED: ${warning}`);
  process.exitCode = 1;
} else if (degraded.length > 0) {
  console.warn("\nLive provider canary: PASS WITH DEGRADED PROVIDER");
  for (const warning of degraded) console.warn(`- ${warning}`);
} else {
  console.log("\nLive provider canary: PASS");
}
