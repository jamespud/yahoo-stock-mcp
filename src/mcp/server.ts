import { readPublicData } from "../services/public-data.js";
import { detailInput, yahooDetails, syncInput, readInput, compareInput, syncProvider, readProvider, compareProviders } from "../services/provider-data.js";
import { readRevisions } from "../services/yahoo-recheck.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveTargets } from "../services/yahoo-sync-mode.js";
import { execute as executeYahooCommand, probe as probeYahooCommand } from "../services/yahoo-command.js";
import { buildSlice } from "../services/yahoo-output-job.js";
import { checkWarehouse, queryWarehouse } from "../quant/warehouse.js";
import { refreshStock } from "../services/yahoo-stock-refresh.js";
import { syncSectors } from "../services/sync.service.js";
import {
  catalogForQuery,
  planYahooFull,
  resumeYahooFull,
  runYahooFull,
  validateManifest,
} from "../services/yahoo-full.service.js";
import {
  queryYahooLeaves,
  readYahooCoverage,
  readYahooPayload,
} from "../storage/yahoo-full.js";
import { queryYahooSeries } from "../storage/yahoo-registry.js";
import { fetchYahooOptionChain } from "../providers/yahoo.js";
import * as q from "../services/query.service.js";
import { listIndicatorMeta } from "../indicators/registry.js";
import { getIndicators } from "../services/indicator.service.js";
import { closeStorageBackend } from "../storage/sqlite.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../package-meta.js";
import { isValidIsoDate, isoDateToUnixSeconds } from "../validation.js";

import { registerQuantTools } from "../quant/tools.js";

const server = new McpServer({
  name: PACKAGE_NAME,
  version: PACKAGE_VERSION,
});

if (process.env.QUANT_ENABLED === "1") registerQuantTools(server);

const isoDateSchema = z
  .string()
  .refine(isValidIsoDate, { message: "Expected a valid calendar date in YYYY-MM-DD format" });

function text(data: unknown): any {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

async function guard(fn: () => Promise<unknown>): Promise<any> {
  try {
    return text(await fn());
  } catch (e: any) {
    return { isError: true, content: [{ type: "text" as const, text: `ERROR: ${e.message}` }] };
  }
}

const publicDataRoot = process.env.YAHOO_STOCK_MCP_PUBLIC_DATA_DIR;
if (publicDataRoot) {
  const snapshot = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/);
  const dataset = z.string().min(1).max(64);
  const page = {
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  };
  server.tool(
    "list_public_data",
    "List published local snapshots and dataset coverage. Supply snapshot and dataset to list partition keys.",
    { snapshot: snapshot.optional(), dataset: dataset.optional(), ...page },
    async request => guard(() => readPublicData(publicDataRoot, "catalog", request))
  );
  server.tool(
    "get_public_data",
    "Read local snapshot rows, newest first. Use list_public_data for names and keys. start/end filter observation dates. asOf filters estimated availability at New York day end. Without asOf all versions are eligible. Filter values are strings. Numbers compare by value, booleans accept true/false, text matches exactly. Select a key for large datasets.",
    {
      snapshot, dataset, key: z.string().min(1).max(160).optional(),
      start: isoDateSchema.optional(), end: isoDateSchema.optional(), asOf: isoDateSchema.optional(),
      filters: z.record(z.string().min(1).max(64), z.string().max(256)).optional(),
      ...page,
    },
    async request => guard(() => readPublicData(publicDataRoot, "query", request))
  );
}

server.registerTool("sync_provider", {
  description: "Archive one Investing GraphQL quote (latest only), full snapshot or one Yahoo supplement page. For experimental Investing daily supply symbol and [from,to) dates for direct access (may return 403), or page {url,text} from a client-provided Investing US historical page (heading with ticker, Daily, MM/DD/YYYY - MM/DD/YYYY, pipe or tab table only). GraphQL checks the quote. Calendar dates use UTC [from,to). For offline snapshot recovery pass replaySnapshotId with the newest ID. Follow nextOffset or nextCursor explicitly.",
  inputSchema: syncInput,
}, async input => guard(() => syncProvider(input)));

server.registerTool("get_provider_data", {
  description: "Read archived provider data offline. Use dataset quote with view prices for sampled prices, without OHLCV. For daily use data for one batch or series for merged dates. Pin snapshotId when paging. Raw offsets count UTF-16 characters.",
  inputSchema: readInput,
}, async input => guard(() => readProvider(input)));

server.registerTool("get_yahoo_details", {
  description: "Read a Yahoo run's archived summary arrays or either earnings calendar. Use the Yahoo ticker. No network requests.",
  inputSchema: detailInput,
}, async input => guard(() => yahooDetails(input)));

server.registerTool("compare_providers", {
  description: "Compare Investing with trusted Yahoo statement projections. Pin snapshotId and yahooRunId to select versions. Difference is an exact decimal string (Investing minus Yahoo) when currencies are verified. Not point-in-time safe.",
  inputSchema: compareInput,
}, async input => guard(() => compareProviders(input)));

server.tool(
  "search_symbol",
  "Search locally stored instruments by symbol or name.",
  { query: z.string().describe("Symbol or name fragment, e.g. NVDA or NVIDIA") },
  async ({ query: qry }) => guard(() => q.searchSymbols(qry))
);

server.tool(
  "get_quote",
  "Get latest quote for a stock: price, 52-week range, key ratios, dividend summary.",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getQuote(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol} (run sync_stock first)`);
      return r;
    })
);

server.tool(
  "get_bars",
  "Get stored OHLCV (1d/1wk/1mo). Omit source for standard bars. Explicit investing reads archived daily batches only. Volume may be rounded. Periods include available dates only.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    source: z.enum(["yahoo", "investing"]).optional(),
    snapshotId: z.number().int().positive().optional().describe("Investing daily revision cutoff"),
    interval: z.enum(["1d", "1wk", "1mo"]).default("1d"),
    from: isoDateSchema.optional().describe("Start date YYYY-MM-DD"),
    to: isoDateSchema.optional().describe("End date YYYY-MM-DD"),
    limit: z.number().int().min(1).max(10000).optional().default(1000),
  },
  async ({ symbol, interval, from, to, limit, source, snapshotId }) =>
    guard(async () => {
      const r = await q.getBars(symbol, interval, from, to, limit, source, snapshotId);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_profile",
  "Get company profile: business summary, sector, industry, employees, address, contact info.",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getProfile(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_financials",
  "Get financial statements (income statement, balance sheet, cash flow) from the database.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    statement: z.enum(["INCOME", "BALANCE", "CASHFLOW"]).optional(),
    period: z.enum(["ANNUAL", "QUARTERLY"]).optional(),
  },
  async ({ symbol, statement, period }) =>
    guard(async () => {
      const r = await q.getFinancials(symbol, statement, period);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_ratios",
  "Get valuation and financial ratios (PE, PS, PB, margins, ROE, beta, etc.).",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getRatios(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_dividends",
  "Get dividend history and dividend summary for a stock.",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getDividends(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_analyst_forecast",
  "Get analyst consensus, buy/hold/sell counts and price targets.",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getForecast(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_earnings",
  "Get earnings history and forecasts (EPS and revenue, actual vs estimate).",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getEarnings(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_holders",
  "Get institutional holders and ownership data.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    limit: z.number().int().min(1).max(100).optional().default(20),
  },
  async ({ symbol, limit }) =>
    guard(async () => {
      const r = await q.getHolders(symbol, limit);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_news",
  "Get recent news for a stock.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    limit: z.number().int().min(1).max(100).optional().default(20),
  },
  async ({ symbol, limit }) =>
    guard(async () => {
      const r = await q.getNews(symbol, limit);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_options",
  "Get stored Yahoo options. By default include expirations on or after today (UTC). Pass an expiration to read a specific date, including stored history.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    expiration: isoDateSchema.optional().describe("Expiration date YYYY-MM-DD"),
  },
  async ({ symbol, expiration }) =>
    guard(async () => {
      const r = await q.getOptions(symbol, expiration);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_option_quote",
  "Fetch live options quotes for a stock directly from Yahoo (on-demand, no DB sync needed): underlying quote, available expirations/strikes, and per-contract bid/ask/last/volume/open interest/IV.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    expiration: isoDateSchema.optional().describe("Expiration date YYYY-MM-DD (default: nearest listed)"),
    type: z.enum(["CALL", "PUT"]).optional().describe("Only return CALL or PUT legs"),
    strike: z.number().optional().describe("Only return legs at this exact strike"),
    limit: z.number().int().min(1).max(2000).optional().default(500).describe("Max legs to return"),
  },
  async ({ symbol, expiration, type, strike, limit }) =>
    guard(async () => {
      const dateUnix = expiration ? isoDateToUnixSeconds(expiration) : undefined;
      const chain = await fetchYahooOptionChain(symbol, dateUnix);
      let legs = chain.legs;
      if (type) legs = legs.filter((l) => l.optionType === type);
      if (strike != null) legs = legs.filter((l) => l.strike === strike);
      legs = legs.slice(0, limit);
      return { ...chain, legs };
    })
);

server.tool(
  "get_company_events",
  "Get forward-looking company events: next earnings date, earnings call, ex-dividend and dividend payment dates.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    limit: z.number().int().min(1).max(100).optional().default(20),
  },
  async ({ symbol, limit }) =>
    guard(async () => {
      const r = await q.getCompanyEvents(symbol, limit);
      if (!r) throw new Error(`instrument not found in DB: ${symbol} (run sync_stock first)`);
      return r;
    })
);

server.tool(
  "get_insider_transactions",
  "Get insider (officer/director) buy/sell transactions.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    limit: z.number().int().min(1).max(100).optional().default(20),
  },
  async ({ symbol, limit }) =>
    guard(async () => {
      const r = await q.getInsiderTransactions(symbol, limit);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_analyst_actions",
  "Get analyst upgrades, downgrades and price-target changes.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    limit: z.number().int().min(1).max(100).optional().default(20),
  },
  async ({ symbol, limit }) =>
    guard(async () => {
      const r = await q.getAnalystActions(symbol, limit);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_earnings_trend",
  "Get quarterly earnings estimate trend: EPS/revenue estimates, growth and recent revisions.",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getEarningsTrend(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_recommendation_trend",
  "Get analyst recommendation trend (strong buy/buy/hold/sell/strong sell) by period.",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getRecommendationTrend(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_fund_holders",
  "Get mutual fund / fund ownership positions.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    limit: z.number().int().min(1).max(100).optional().default(20),
  },
  async ({ symbol, limit }) =>
    guard(async () => {
      const r = await q.getFundHolders(symbol, limit);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_short_interest",
  "Get short interest snapshot: shares short, short ratio, % of float, days to cover.",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getShortInterest(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_holder_breakdown",
  "Get ownership structure: insider % and institutional % held, float % and count.",
  { symbol: z.string().describe("Ticker, e.g. NVDA") },
  async ({ symbol }) =>
    guard(async () => {
      const r = await q.getHolderBreakdown(symbol);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_intraday_bars",
  "Get stored intraday OHLCV bars. Disputed 5m bars are withheld and reported in qualityGaps. Affected 1m bars remain available with disputedWindowStartMs and a minuteRisk summary.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    interval: z.enum(["1m", "5m", "15m", "30m", "60m"]).default("15m"),
    from: isoDateSchema.optional().describe("Start date YYYY-MM-DD"),
    to: isoDateSchema.optional().describe("End date YYYY-MM-DD"),
    limit: z.number().int().min(1).max(20000).optional().default(5000),
  },
  async ({ symbol, interval, from, to, limit }) =>
    guard(async () => {
      const r = await q.getIntradayBars(symbol, interval, from, to, limit);
      if (!r) throw new Error(`instrument not found in DB: ${symbol}`);
      return r;
    })
);

server.tool(
  "get_indicators",
  "Compute technical indicators from stored bars (SMA/EMA/RSI/MACD/KDJ/ATR/ADX/OBV/BBANDS/... call list_indicators for the full catalog). Returns a date-aligned series plus the latest value per channel. For 1m, check minuteRisk before using values derived from disputed windows, including warm-up inputs.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    source: z.literal("investing").optional().describe("Use Investing daily archives only (1d). Omit for standard inputs."),
    snapshotId: z.number().int().positive().optional().describe("Investing daily revision cutoff"),
    indicators: z
      .array(
        z.union([
          z.string().describe('Indicator shorthand, e.g. "RSI" or "MACD(12,26,9)"'),
          z.object({
            name: z.string().describe('Indicator name, e.g. "MACD"'),
            params: z.record(z.string(), z.number()).optional().describe("Named parameters; see list_indicators"),
            outputs: z.array(z.string()).optional().describe("Subset of output channels to return"),
          }),
        ])
      )
      .min(1)
      .describe('Indicators to compute, e.g. ["RSI(14)", {"name": "MACD"}]'),
    interval: z
      .enum(["1d", "1wk", "1mo"])
      .optional()
      .describe("Daily/weekly/monthly bars (default 1d; mutually exclusive with intraday)"),
    intraday: z.enum(["1m", "5m", "15m", "30m", "60m"]).optional().describe("Use minute bars instead of interval"),
    basis: z
      .enum(["adjusted", "raw"])
      .optional()
      .default("adjusted")
      .describe("adjusted rescales OHLC by adjClose/close; intraday always uses raw"),
    from: isoDateSchema.optional().describe("Start date YYYY-MM-DD"),
    to: isoDateSchema.optional().describe("End date YYYY-MM-DD"),
    limit: z.number().int().min(1).max(5000).optional().default(250).describe("Number of output points"),
  },
  async ({ symbol, indicators, interval, intraday, basis, from, to, limit, source, snapshotId }) =>
    guard(() =>
      getIndicators({
        symbol, source, snapshotId,
        indicators: indicators as Array<string | { name: string; params?: Record<string, number>; outputs?: string[] }>,
        interval,
        intraday,
        basis,
        from,
        to,
        limit,
      })
    )
);

server.tool(
  "list_indicators",
  "List every supported technical indicator with its group, parameters (defaults and ranges), output channels and warm-up length.",
  {},
  async () => guard(async () => listIndicatorMeta())
);

server.tool(
  "list_sectors",
  "List the GICS sector catalog (11 sectors + S&P 500 benchmark), each mapped to its SPDR sector ETF.",
  {},
  async () => guard(async () => {
    const r = await q.listSectors();
    if (!r) throw new Error("sector catalog not found (run db:init / sync_sectors)");
    return r;
  })
);

server.tool(
  "get_sector_performance",
  "Sector rotation view: latest price and 1d/5d/20d returns for every GICS sector ETF, ranked by 1-day change, plus the SPY benchmark.",
  {},
  async () => guard(async () => {
    const r = await q.getSectorPerformance();
    if (!r?.sectors.length) throw new Error("no sector data synced yet (run sync_sectors first)");
    return r;
  })
);

server.tool(
  "get_sector_members",
  "Get a sector's top constituents with weights (from the sector ETF's topHoldings).",
  {
    sector: z.string().describe("Sector code, e.g. XLK (Technology) or ETF symbol"),
    limit: z.number().int().min(1).max(200).optional().default(20),
  },
  async ({ sector, limit }) =>
    guard(async () => {
      const code = sector.toUpperCase();
      const r = await q.getSectorMembers(code, limit);
      if (!r) throw new Error(`no members for sector ${code} (run sync_sectors first)`);
      return r;
    })
);

server.tool(
  "sync_sectors",
  "Sync all GICS sector ETFs (quote, ~30d bars) and their top-holding constituents into the database. members=false skips constituent refresh.",
  {
    members: z.boolean().optional().default(true).describe("Also refresh sector_members from ETF topHoldings"),
  },
  async ({ members }) =>
    guard(async () => {
      const r = await syncSectors({ members });
      return { synced: r.sectors.length, status: r.status, warnings: r.warnings, sectors: r.sectors };
    })
);

server.tool(
  "sync_stock",
  "Refresh one stock from archived Yahoo responses and independent Investing data. Resume a paused refresh with sync_yahoo using resumeId.",
  {
    symbol: z.string().describe("Ticker, e.g. NVDA"),
    mode: z.enum(["incremental", "full"]).default("incremental"),
    intraday: z.enum(["1m", "5m", "15m", "30m", "60m"]).optional().describe("Also sync intraday bars at this interval"),
  },
  async ({ symbol, mode, intraday }) =>
    guard(async () => {
      return refreshStock(symbol, mode, intraday, { timeBudgetMs: 20_000 });
    })
);

const yahooStrategy = z.enum(["incremental", "full", "exhaustive"]);
const yahooManifestSchema = z.object({
  strategy: yahooStrategy.optional().describe("Yahoo capture strategy (default full)"),
  symbols: z.array(z.string().min(1)).optional(),
  regions: z.array(z.string().min(1)).optional(),
  universe: z.array(z.string().min(1)).optional(),
  probeMarkets: z.array(z.string().min(1)).optional(),
  depth: z.number().int().min(0).max(4).optional(),
  priority: z.number().int().optional(),
  datasets: z.array(z.string().min(1)).optional(),
  outputs: z.array(z.enum(["archive", "standard", "analytics"])).optional(),
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional(),
  queries: z.array(z.string().min(1)).optional(),
  screens: z.array(z.string().min(1)).optional().describe("Yahoo predefined screener IDs"),
  sectors: z.array(z.string().min(1)).optional(),
  industries: z.array(z.string().min(1)).optional(),
  lang: z.string().min(1).optional(),
  includeDiscovery: z.boolean().optional(),
  maxRequests: z.number().int().positive().optional(),
  maxBytes: z.number().int().positive().optional(),
  streamSeconds: z.number().int().positive().optional(),
  fullHistory: z.boolean().optional(),
}).strict();

server.tool(
  "sync_yahoo",
  "Run or resume a persistent Yahoo capture. Returns a resume id when the 20-second MCP work slice or a budget pauses it.",
  {
    manifest: yahooManifestSchema.optional().describe("Symbols/regions/queries/sectors plus optional discovery and budgets"),
    strategy: yahooStrategy.optional().describe("Override manifest.strategy for a new run only (default full)"),
    resume: z.string().trim().min(1).optional().describe("runId returned by a paused sync_yahoo call"),
    dryRun: z.boolean().optional().default(false).describe("Return the catalog plan without network or database writes"),
    maxRequests: z.number().int().positive().optional().describe("Increase/limit HTTP request budget for this slice or resume"),
    maxBytes: z.number().int().positive().optional().describe("Increase/limit archived byte budget for this slice or resume"),
  },
  async ({ manifest, strategy, resume, dryRun, maxRequests, maxBytes }) => guard(async () => {
    if (manifest && resume) throw new Error("manifest and resume are mutually exclusive");
    const options = { maxRequests, maxBytes, timeBudgetMs: 20_000 };
    if (resume) {
      if (strategy !== undefined) throw new Error("strategy cannot be changed on resume");
      if (dryRun) throw new Error("dryRun requires manifest and cannot resume a run");
      return executeYahooCommand({ resume }, { ...options, dryRun: false });
    }
    if (!manifest) throw new Error("one of manifest or resume is required");
    const validated = validateManifest({
      ...manifest,
      strategy: strategy ?? manifest.strategy ?? "full",
      ...(maxRequests === undefined ? {} : { maxRequests }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });
    if (validated.symbols?.length) {
      const targets = resolveTargets(process.env.YAHOO_STOCK_MCP_SQLITE_PATH, validated.symbols, "all");
      validated.symbols = [...new Set(targets.map(target => target.yahooSymbol))];
    }
    return executeYahooCommand(validated, { ...options, dryRun });
  })
);

server.tool(
  "probe_yahoo",
  "Run bounded read-only Yahoo market diagnostics without writing business snapshots or changing budgets.",
  { market: z.string().trim().min(1).describe("Yahoo market region, e.g. US, HK or JP") },
  async ({ market }) => guard(() => probeYahooCommand(market))
);

server.tool(
  "get_yahoo_coverage",
  "Inspect persistent Yahoo run coverage: task/capture/leaf counts, status, byte ranges and issues per dataset. For completed rechecks, pass runId and view=revisions to page native changes. Check published and reason for changes held back from publication.",
  {
    view: z.enum(["coverage", "revisions"]).optional(),
    runId: z.string().optional(),
    dataset: z.string().optional(),
    scopeKey: z.string().optional(),
    status: z.string().optional(),
    limit: z.number().int().min(1).max(500).optional().default(100),
    offset: z.number().int().min(0).optional().default(0),
  },
  async ({view, ...filters}) => guard(async () => {
    if (view !== "revisions") return readYahooCoverage(filters);
    if (!filters.runId || filters.dataset || filters.scopeKey || filters.status)
      throw new Error("view=revisions requires runId and accepts only limit and offset");
    return readRevisions(filters.runId, filters.offset, filters.limit);
  })
);

server.tool(
  "get_yahoo_series",
  "Read stored Yahoo series observations, fields, templates or capabilities. Repeat the same view and filters with nextCursor as cursor to stay on the original snapshot.",
  {
    runId: z.string().trim().min(1).optional().describe("Defaults to the latest run"),
    symbol: z.string().trim().min(1).optional().describe("Yahoo symbol for observations or capabilities"),
    key: z.string().trim().min(1).optional().describe("Series key, e.g. EQT07_12M (except templates)"),
    view: z.enum(["fields", "observations", "templates", "capabilities"]).default("observations"),
    cursor: z.string().min(1).optional().describe("Opaque nextCursor from the previous page"),
    offset: z.number().int().min(0).optional().describe("Legacy replay only. Cannot be combined with cursor."),
    limit: z.number().int().min(1).max(500).default(100),
  },
  async (filters) => guard(async () => {
    const page = await queryYahooSeries(filters);
    // Preserve the original empty-response shape for callers probing coverage.
    if (!page.rows.length && !filters.cursor) {
      return { runId: page.runId, view: page.view, rows: [], nextOffset: null };
    }
    return page;
  })
);

server.tool(
  "get_yahoo_history",
  "Query lossless flattened Yahoo business leaves by run, dataset, scope, variant, JSON Pointer prefix/contains or value. Cursor pagination is stable.",
  {
    runId: z.string().optional(),
    dataset: z.string().optional(),
    scopeKey: z.string().optional(),
    variant: z.string().optional(),
    captureId: z.string().optional(),
    pathPrefix: z.string().optional().describe("JSON Pointer prefix, e.g. /quoteSummary/result/0"),
    pathContains: z.string().optional(),
    valueContains: z.string().optional(),
    valueType: z.enum(["null", "boolean", "number", "string", "array", "object"]).optional(),
    cursor: z.string().optional(),
    scanBytes: z.number().int().min(1).max(16777216).optional().describe("Soft scan limit in uncompressed bytes. One whole object can exceed it. Continue even after an empty page when nextCursor is set."),
    limit: z.number().int().min(1).max(500).optional().default(100),
  },
  async (args) => guard(() => queryYahooLeaves(args))
);

server.tool(
  "get_yahoo_payload",
  "Read a redacted Yahoo capture. Omit pointer to read raw UTF-8 bytes in base64 chunks; provide a JSON Pointer to read the exact original value including unsafe-size numeric literals.",
  {
    runId: z.string().optional(),
    captureId: z.string().describe("captureId returned by get_yahoo_coverage or get_yahoo_history"),
    pointer: z.string().optional().describe("Optional JSON Pointer inside the captured body"),
    offset: z.number().int().min(0).optional().default(0),
    maxBytes: z.number().int().min(1).max(262144).optional().default(65536),
  },
  async ({ runId, captureId, pointer, offset, maxBytes }) => guard(async () => {
    const payload = await readYahooPayload({ runId, captureId, pointer, offset, maxBytes });
    if (!payload) throw new Error(`Yahoo capture not found: ${captureId}`);
    return payload;
  })
);

server.tool(
  "get_yahoo_analytics",
  "Inspect, build or query the optional versioned Yahoo analytics warehouse. For intraday OHLCV use request.view=bars to count each interval and timestamp once. The default observations view retains revisions. In bars, requireCorroboration=true excludes unconfirmed 5m bars. Set excludeDisputedMinutes=true to also omit 1m inputs from disputed 5m windows. Check minuteRisk for affected counts.",
  {
    operation: z.enum(["check", "build", "query"]),
    inputId: z.string().trim().min(1).optional(),
    jobId: z.string().trim().min(1).optional(),
    generationId: z.string().trim().min(1).optional(),
    request: z.record(z.string(), z.unknown()).optional(),
  },
  async ({ operation, inputId, jobId, generationId, request }) => guard(async () => {
    if (operation === "check") return { available: await checkWarehouse(AbortSignal.timeout(20_000)) };
    if (operation === "build") {
      if (!inputId) throw new Error("inputId is required for build");
      return buildSlice(inputId, jobId, AbortSignal.timeout(20_000));
    }
    if (!generationId) throw new Error("generationId is required for query");
    return queryWarehouse(generationId, request ?? {});
  })
);

server.tool(
  "get_yahoo_catalog",
  "List built-in Yahoo datasets, endpoints and dynamic discovery rules. Use get_yahoo_series to inspect stored series.",
  {},
  async () => guard(async () => catalogForQuery())
);

export async function startMcpServer(): Promise<void> {
  const transport = new StdioServerTransport();
  // Exit when the client closes stdin. The SDK's stdio transport does not 
  // wire stdin 'end'/'close' to onclose, so the open database handle would
  // otherwise keep the process alive and Close() would hang.
  const shutdown = async () => {
    closeStorageBackend();
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  await server.connect(transport);
  process.on("SIGINT", async () => {
    closeStorageBackend();
    process.exit(0);
  });
  process.on("SIGTERM", async () => {
    closeStorageBackend();
    process.exit(0);
  });
}
