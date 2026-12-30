import { config } from "../config.js";
// Reads and writes both go through the unified backend: the SQLite path performs no MySQL I/O.
import { query, sqliteDatabase, sqlitePath, withSqliteTransaction } from "../storage/sqlite.js";
import type { SqliteConnection } from "../storage/database.js";
import { assertProviderIdentity } from "../storage/provider-identity.js";
import { trustedInvestingFinancials, validateInvestingSnapshot } from "../providers/investing-quality.js";
import { executeSync, executeBatchSync, executeBatch, upsertUpdates, type Statement } from "../storage/write.js";
import { financialReplacement, priorityMergeClause, priorityReplaceClause } from "../storage/upsert.js";
import { archiveSnapshot } from "../storage/provider-snapshots.js";
import { fetchInvestingSnapshot, type InvestingEvidence, type InvestingSnapshot } from "../providers/investing.js";
import { type Provider } from "../providers/priority.js";
import { canonicalizeRatioValue } from "../providers/ratios.js";
import type { AnalystForecast, CompanyEvent, Dividend, FinancialField, RatioValue } from "../providers/types.js";

type Db = SqliteConnection["db"];

type InstrumentRow = {
  id: number;
  symbol: string;
  yahoo_symbol: string | null;
  investing_id: number | null;
};

export type IntradayInterval = "1m" | "5m" | "15m" | "30m" | "60m";

export const INCREMENTAL_BAR_REPLAY_DAYS = 3;

export function incrementalBarsFrom(lastBarDate: unknown, nowMs = Date.now()): string {
  const anchor = lastBarDate ? new Date(lastBarDate as string | number | Date) : new Date(nowMs);
  const replayDays = lastBarDate ? INCREMENTAL_BAR_REPLAY_DAYS : 30;
  anchor.setUTCDate(anchor.getUTCDate() - replayDays);
  return anchor.toISOString().slice(0, 10);
}

export function incrementalBarsStartFromCoverage(
  preferredLastBarDate: unknown,
  anyLastBarDate: unknown,
  barsStartDate = config.barsStartDate,
  nowMs = Date.now()
): string {
  if (preferredLastBarDate) return incrementalBarsFrom(preferredLastBarDate, nowMs);
  if (anyLastBarDate) return barsStartDate;
  return incrementalBarsFrom(null, nowMs);
}

/** Bars are Yahoo-only; any other stored source is treated as stale coverage. */
export async function incrementalBarsStart(
  instrumentId: number,
  nowMs = Date.now()
): Promise<string> {
  const rows = await query<Array<{ preferred_last: unknown; any_last: unknown }>>(
    `SELECT
       MAX(CASE WHEN source = 'yahoo' THEN trade_date END) AS preferred_last,
       MAX(trade_date) AS any_last
     FROM daily_bars
     WHERE instrument_id = ?`,
    [instrumentId]
  );
  return incrementalBarsStartFromCoverage(
    rows[0]?.preferred_last ?? null,
    rows[0]?.any_last ?? null,
    config.barsStartDate,
    nowMs
  );
}

export type SyncComponentStatus = "ok" | "failed" | "skipped";
export interface SyncComponentResult {
  status: SyncComponentStatus;
  count?: number;
  error?: string;
}
export type SyncStatus = "success" | "partial" | "failed";

export function summarizeSyncStatus(components: Record<string, SyncComponentResult>): SyncStatus {
  const attempted = Object.values(components).filter((c) => c.status !== "skipped");
  const failed = attempted.filter((c) => c.status === "failed").length;
  if (failed === 0) return "success";
  return failed === attempted.length ? "failed" : "partial";
}

export function summarizeBatchSyncStatus(statuses: SyncStatus[]): SyncStatus {
  if (statuses.length === 0 || statuses.every((status) => status === "success")) return "success";
  return statuses.every((status) => status === "failed") ? "failed" : "partial";
}

// Only projection can advance quote and bar cursors. Provider completion
// records the aggregate outcome without rewriting either cursor.
export function recordStockOutcome(
  db: Awaited<ReturnType<typeof sqliteDatabase>>,
  instrumentId: number,
  full: boolean,
  success: boolean,
  warnings: readonly string[]
): void {
  const fullSuccess = Number(full && success);
  db.prepare(`INSERT INTO sync_state
    (instrument_id,full_synced,last_full_sync_at,last_incremental_at,error_count,last_error)
    VALUES (?, ?, CASE WHEN ? THEN CURRENT_TIMESTAMP END, CASE WHEN ? THEN CURRENT_TIMESTAMP END, ?, ?)
    ON CONFLICT(instrument_id) DO UPDATE SET
      full_synced=MAX(sync_state.full_synced,excluded.full_synced),
      last_full_sync_at=COALESCE(excluded.last_full_sync_at,sync_state.last_full_sync_at),
      last_incremental_at=COALESCE(excluded.last_incremental_at,sync_state.last_incremental_at),
      error_count=excluded.error_count, last_error=excluded.last_error`)
    .run(instrumentId, fullSuccess, fullSuccess, Number(!full), warnings.length, warnings.at(-1) ?? null);
}

function applyInvestingProfile(
  db: Db,
  instrumentId: number,
  { identity, profile }: InvestingSnapshot,
  primary: Provider,
  observedAt: string
): void {
  // Resolve provider priority against the current row in the write itself.
  const fields = {
    name: identity.name, exchange: identity.exchange, sector: profile.sector,
    industry: profile.industry, business_summary: profile.businessSummary,
    employees: profile.employees, website: profile.web, street_address: profile.streetAddress,
    city: profile.city, country: profile.country, phone: profile.phone,
  };
  const updates = Object.keys(fields).map(column =>
    primary === "investing" ? `${column}=COALESCE(?,${column})` : `${column}=COALESCE(${column},?)`
  );
  executeSync(db, {
    sql: `UPDATE instruments SET investing_id=COALESCE(?,investing_id), ${updates.join(", ")},
            updated_at=MAX(updated_at,datetime(?)) WHERE id=?`,
    params: [identity.investingId, ...Object.values(fields).map(value => value ?? null), observedAt, instrumentId],
  }, "Investing profile update");
}

// Only Investing may write through these helpers. Yahoo data requires a V6 capture.
function requireInvesting(rows: readonly {source: string}[]) {
  if (rows.some(row => row.source !== "investing")) throw new Error("Yahoo writes require archived V6 evidence");
}

export async function saveFinancials(
  instrumentId: number,
  fields: FinancialField[],
  primary: Provider = config.primaryProvider
): Promise<void> {
  const statements = financialsStatements(instrumentId, fields, primary);
  for (let i = 0; i < statements.length; i += 500) {
    await executeBatch(statements.slice(i, i + 500), "financial_statements");
  }
}

function financialsStatements(
  instrumentId: number,
  fields: FinancialField[],
  primary: Provider = config.primaryProvider
): Statement[] {
  requireInvesting(fields);
  const observed = fields.filter((f) => f.value != null);
  if (observed.length === 0) return [];
  const keep = financialReplacement(primary);
  const stmtColumns =
    "instrument_id, statement_type, period_type, period_end, field_name, value, currency, source, value_basis";
  return observed.map((f) => ({
    sql:
      `INSERT INTO financial_statements (${stmtColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)` +
      ` ON CONFLICT (instrument_id, statement_type, period_type, period_end, field_name)` +
      ` DO UPDATE SET ${keep.sql}`,
    params: [
      instrumentId, f.statementType, f.periodType, f.periodEnd, f.fieldName, f.valueText ?? f.value, f.currency, f.source,
      f.valueBasis ?? "unknown",
      ...keep.params,
    ],
    decimals: [{ index: 5, column: "financial_statements.value" }],
  }));
}

export async function saveRatios(
  instrumentId: number,
  ratios: RatioValue[],
  primary: Provider = config.primaryProvider
): Promise<void> {
  await executeBatch(ratiosStatements(instrumentId, ratios, primary), "ratios");
}

function ratiosStatements(
  instrumentId: number,
  ratios: RatioValue[],
  primary: Provider = config.primaryProvider
): Statement[] {
  requireInvesting(ratios);
  const observed = ratios
    .map(canonicalizeRatioValue)
    .filter((r) => r.value != null);
  if (observed.length === 0) return [];
  const keep = priorityReplaceClause(primary, "ratios", ["value"]);
  return observed.map((r) => ({
    sql:
      `INSERT INTO ratios (instrument_id, metric, as_of, value, source) VALUES (?, ?, ?, ?, ?)` +
      ` ON CONFLICT (instrument_id, metric, as_of) DO UPDATE SET ${keep.sql}`,
    params: [instrumentId, r.metric, r.asOf, r.value, r.source, ...keep.params],
    decimals: [{ index: 3, column: "ratios.value" }],
  }));
}

function forecastNumber(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function sameAnalystForecast(
  stored: Record<string, unknown>,
  forecast: AnalystForecast
): boolean {
  return (
    (stored.consensus == null ? null : String(stored.consensus)) === forecast.consensus &&
    forecastNumber(stored.n_buy) === forecastNumber(forecast.nBuy) &&
    forecastNumber(stored.n_hold) === forecastNumber(forecast.nHold) &&
    forecastNumber(stored.n_sell) === forecastNumber(forecast.nSell) &&
    forecastNumber(stored.n_estimates) === forecastNumber(forecast.nEstimates) &&
    forecastNumber(stored.target_high) === forecastNumber(forecast.targetHigh) &&
    forecastNumber(stored.target_low) === forecastNumber(forecast.targetLow) &&
    forecastNumber(stored.target_mean) === forecastNumber(forecast.targetMean)
  );
}

export async function saveAnalystForecast(
  instrumentId: number,
  forecast: AnalystForecast
): Promise<boolean> {
  return writeAnalystForecast(await sqliteDatabase(), instrumentId, forecast);
}

function writeAnalystForecast(db: Db, instrumentId: number, forecast: AnalystForecast): boolean {
  requireInvesting([forecast]);
  const latest = db.prepare(
    `SELECT consensus, n_buy, n_hold, n_sell, n_estimates, target_high, target_low, target_mean
     FROM analyst_forecasts
     WHERE instrument_id = ? AND source = ?
     ORDER BY as_of DESC
     LIMIT 1`
  ).get(instrumentId, forecast.source);

  if (latest && sameAnalystForecast(latest, forecast)) return false;

  const forecastUpdates = upsertUpdates([
    "consensus",
    "n_buy",
    "n_hold",
    "n_sell",
    "n_estimates",
    "target_high",
    "target_low",
    "target_mean",
  ]);
  const forecastColumns =
    "instrument_id, as_of, consensus, n_buy, n_hold, n_sell, n_estimates, target_high, target_low, target_mean, source";
  executeSync(db,
    {
      sql:
        `INSERT INTO analyst_forecasts (${forecastColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` +
        ` ON CONFLICT (instrument_id, as_of, source) DO UPDATE SET ${forecastUpdates}`,
      decimals: [
        { index: 7, column: "analyst_forecasts.target_high" },
        { index: 8, column: "analyst_forecasts.target_low" },
        { index: 9, column: "analyst_forecasts.target_mean" },
      ],
      params: [
        instrumentId,
        forecast.asOf,
        forecast.consensus,
        forecast.nBuy,
        forecast.nHold,
        forecast.nSell,
        forecast.nEstimates,
        forecast.targetHigh,
        forecast.targetLow,
        forecast.targetMean,
        forecast.source,
      ],
    },
    "analyst_forecasts"
  );
  return true;
}

export async function saveDividends(
  instrumentId: number,
  dividends: Dividend[],
  primary: Provider = config.primaryProvider
): Promise<void> {
  await executeBatch(dividendsStatements(instrumentId, dividends, primary), "dividends");
}

function dividendsStatements(
  instrumentId: number,
  dividends: Dividend[],
  primary: Provider = config.primaryProvider
): Statement[] {
  requireInvesting(dividends);
  if (dividends.length === 0) return [];
  const mergeColumns = ["amount", "pay_date", "ttm_dividend", "yield_pct"];
  const keep = priorityMergeClause(primary, "dividends", mergeColumns);
  return dividends.map((d) => ({
    sql:
      `INSERT INTO dividends (instrument_id, ex_date, amount, pay_date, ttm_dividend, yield_pct, source)` +
      ` VALUES (?, ?, ?, ?, ?, ?, ?)` +
      ` ON CONFLICT (instrument_id, ex_date) DO UPDATE SET ${keep.sql}`,
    params: [instrumentId, d.exDate, d.amount, d.payDate, d.ttmDividend, d.yieldPct, d.source, ...keep.params],
    decimals: [
      { index: 2, column: "dividends.amount" },
      { index: 4, column: "dividends.ttm_dividend" },
      { index: 5, column: "dividends.yield_pct" },
    ],
  }));
}

export async function saveCompanyEvents(
  instrumentId: number,
  events: CompanyEvent[],
  primary: Provider = config.primaryProvider
): Promise<void> {
  await executeBatch(companyEventsStatements(instrumentId, events, primary), "company_events");
}

function companyEventsStatements(
  instrumentId: number,
  events: CompanyEvent[],
  primary: Provider = config.primaryProvider
): Statement[] {
  requireInvesting(events);
  if (events.length === 0) return [];
  const mergeColumns = ["event_date", "details"];
  const keep = priorityMergeClause(primary, "company_events", mergeColumns);
  const eventCols = "instrument_id, event_type, event_date, details, source";
  return events.map((e) => ({
    sql:
      `INSERT INTO company_events (${eventCols}) VALUES (?, ?, ?, ?, ?)` +
      ` ON CONFLICT (instrument_id, event_type) DO UPDATE SET ${keep.sql}`,
    params: [instrumentId, e.eventType, e.eventDate, e.details, e.source, ...keep.params],
  }));
}

function syncInvestingCalendar(db: Db, instrument: InstrumentRow, nextEarningsDate: string | null): void {
  if (!nextEarningsDate) return;
  executeBatchSync(db, companyEventsStatements(instrument.id, [{
    eventType: "EARNINGS",
    eventDate: nextEarningsDate,
    details: null,
    source: "investing",
  }]), "company_events");
}

// Race only the read. A late HTTP response cannot enter the persistence path,
// and the caller can release its run lease before returning a paused result.
async function investingSnapshot(symbol: string, evidence: InvestingEvidence, signal?: AbortSignal) {
  if (!signal) return fetchInvestingSnapshot(symbol, evidence);
  signal.throwIfAborted();
  let interrupt!: () => void;
  const stop = new Promise<null>(resolve => {
    interrupt = () => resolve(null);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  try {
    return await Promise.race([fetchInvestingSnapshot(symbol, evidence), stop]);
  } finally {
    signal.removeEventListener("abort", interrupt);
  }
}

function writeInvestingSnapshot(db: Db, instrument: InstrumentRow, snapshot: InvestingSnapshot, observedAt: string) {
  const today = observedAt.slice(0, 10);
  const trusted = trustedInvestingFinancials(snapshot.financials);
  executeBatchSync(db, financialsStatements(instrument.id, trusted), "financial_statements");
  executeBatchSync(db, ratiosStatements(instrument.id, snapshot.ratios), "ratios");
  executeBatchSync(db, dividendsStatements(instrument.id, snapshot.dividends), "dividends");
  const summaryKeep = priorityReplaceClause(config.primaryProvider, "dividends_summary", [
    "dividend_yield", "payout_ratio", "annualized_payout", "five_year_growth", "next_dividend_date",
  ]);
  executeSync(db,
    {
      sql:
        `INSERT INTO dividends_summary (instrument_id, dividend_yield, payout_ratio, annualized_payout, five_year_growth, next_dividend_date, source)` +
        ` VALUES (?, ?, ?, ?, ?, ?, 'investing')` +
        ` ON CONFLICT (instrument_id) DO UPDATE SET ${summaryKeep.sql}`,
      decimals: [
        { index: 1, column: "dividends_summary.dividend_yield" },
        { index: 2, column: "dividends_summary.payout_ratio" },
        { index: 3, column: "dividends_summary.annualized_payout" },
        { index: 4, column: "dividends_summary.five_year_growth" },
      ],
      params: [
        instrument.id,
        snapshot.dividendSummary.yield,
        snapshot.dividendSummary.payoutRatio,
        snapshot.dividendSummary.annualizedPayout,
        snapshot.dividendSummary.fiveYearGrowth,
        snapshot.dividendSummary.nextDividendDate,
        ...summaryKeep.params,
      ],
    },
    "dividends_summary"
  );

  if (snapshot.forecast) {
    writeAnalystForecast(db, instrument.id, snapshot.forecast);
  }

  const holderUpd = upsertUpdates(["shares_held", "percent_of_shares", "total_value"]);
  const holderCols = "instrument_id, holding_date, owner_name, shares_held, percent_of_shares, percent_of_portfolio, shares_changed, total_value, source";
  const holderStmts = snapshot.holders.map((h) => ({
    sql: `INSERT INTO holders (${holderCols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'investing') ON CONFLICT (instrument_id, holding_date, owner_name, source) DO UPDATE SET ${holderUpd}`,
    params: [instrument.id, h.holdingDate, h.ownerName, h.sharesHeld, h.percentOfShares, h.percentOfPortfolio, h.sharesChanged, h.totalValue],
    decimals: [
      { index: 3, column: "holders.shares_held" },
      { index: 4, column: "holders.percent_of_shares" },
      { index: 5, column: "holders.percent_of_portfolio" },
      { index: 6, column: "holders.shares_changed" },
      { index: 7, column: "holders.total_value" },
    ],
  }));
  if (holderStmts.length) executeBatchSync(db, holderStmts, "holders");

  if (snapshot.institutionalHoldings.percent != null) {
    executeBatchSync(db, ratiosStatements(instrument.id, [{
      metric: "institutional_holdings_pct",
      value: snapshot.institutionalHoldings.percent,
      asOf: today,
      source: "investing",
    }]), "ratios");
  }

  // A partial report cannot withdraw previously observed earnings.
  const earnUpd = ["eps_actual", "eps_forecast", "revenue_actual", "revenue_forecast"]
    .map(column => `${column}=COALESCE(excluded.${column},earnings.${column})`).join(", ");
  const earnCols =
    "instrument_id, report_year, report_month, report_date, eps_actual, eps_forecast, revenue_actual, revenue_forecast, source, period_type";
  const earnStmts = snapshot.earnings.map((e) => ({
    sql: `INSERT INTO earnings (${earnCols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'investing', ?) ON CONFLICT DO UPDATE SET ${earnUpd}`,
    params: [instrument.id, e.reportYear, e.periodType === "ANNUAL" ? null : e.reportMonth, e.reportDate, e.epsActual, e.epsForecast, e.revenueActual, e.revenueForecast, e.periodType],
    decimals: [
      { index: 4, column: "earnings.eps_actual" },
      { index: 5, column: "earnings.eps_forecast" },
      { index: 6, column: "earnings.revenue_actual" },
      { index: 7, column: "earnings.revenue_forecast" },
    ],
  }));
  if (earnStmts.length) executeBatchSync(db, earnStmts, "earnings");

  // forward calendar: next earnings date from investing
  syncInvestingCalendar(db, instrument, snapshot.nextEarningsDate);
  applyInvestingProfile(db, instrument.id, snapshot, config.primaryProvider, observedAt);
  return { observations: snapshot.financials.length, eligible: trusted.length };
}

function lookupInstrument(db: Db, symbol: string) {
  return db.prepare("SELECT id,symbol,yahoo_symbol,investing_id FROM instruments WHERE symbol=?")
    .get(symbol) as InstrumentRow | undefined;
}

function checkIdentity(db: Db, symbol: string, ticker: string, { identity }: InvestingSnapshot) {
  const normalize = (value: string) => value.toUpperCase().replaceAll("-", ".");
  if (!identity.ticker || normalize(identity.ticker) !== normalize(ticker) ||
      !Number.isSafeInteger(identity.investingId) || identity.investingId <= 0)
    throw new Error("Investing snapshot identity mismatch for " + symbol);
  assertProviderIdentity(db, symbol, ticker, identity.investingId, identity.exchange ?? null);
}

// Read the same durable input for initial projection and recovery. Hold the write
// lock from the newest-version check through registration and every standard write.
function projectInvestingSnapshot(db: Db, symbol: string, snapshotId: number) {
  return withSqliteTransaction(db, () => {
    const row = db.prepare(`SELECT id, observed_at, request_json, normalized_json FROM provider_snapshots
      WHERE provider='investing' AND dataset='snapshot' AND scope=?
      ORDER BY observed_at DESC, id DESC LIMIT 1`).get(symbol);
    if (!row || row.id !== snapshotId) throw new Error("Only the newest Investing snapshot can be replayed for " + symbol);
    const request = JSON.parse(String(row.request_json));
    if (request.bindingPolicy !== "local-v1")
      throw Error("Cannot replay a snapshot without capture-time ownership evidence. Sync a new snapshot for " + symbol);
    const snapshot: InvestingSnapshot = JSON.parse(String(row.normalized_json));
    if (request.currencyPolicy !== "reported-only") {
      for (const field of snapshot.financials) field.currency = "UNKNOWN";
    }
    checkIdentity(db, symbol, request.symbol, snapshot);
    validateInvestingSnapshot(snapshot);
    const binding = db.prepare("SELECT instrument_id FROM provider_snapshot_bindings WHERE snapshot_id=?").get(snapshotId);
    let current = lookupInstrument(db, symbol);
    if (!binding && !current && request.register === true) {
      db.prepare("INSERT INTO instruments(symbol) VALUES (?)").run(symbol);
      current = lookupInstrument(db, symbol);
      if (!current) throw Error("Missing registered instrument: " + symbol);
      assertProviderIdentity(db, symbol, request.symbol, snapshot.identity.investingId, snapshot.identity.exchange);
      db.prepare("INSERT INTO provider_snapshot_bindings(snapshot_id,instrument_id) VALUES (?,?)")
        .run(snapshotId, current.id);
    } else if (!binding || binding.instrument_id == null || binding.instrument_id !== current?.id) {
      throw new Error("Investing snapshot no longer bound to this instrument: " + symbol);
    }
    if (!current || (request.instrumentId != null && current.id !== request.instrumentId))
      throw new Error("Investing instrument ID changed for " + symbol);
    const financialQuality = writeInvestingSnapshot(db, current, snapshot, new Date(Number(row.observed_at)).toISOString());
    return {
      symbol, snapshotId, financialQuality, status: "success" as const,
      components: { investingSnapshot: { status: "ok" }, profile: { status: "ok" } } satisfies Record<string, SyncComponentResult>,
      warnings: [] as string[],
    };
  });
}

export async function replayInvestingSnapshot(symbol: string, snapshotId: number) {
  return projectInvestingSnapshot(await sqliteDatabase(), symbol, snapshotId);
}

export async function syncInvesting(
  symbol: string, opts: { signal?: AbortSignal; register?: boolean } = {}
) {
  const db = await sqliteDatabase();
  const previous = lookupInstrument(db, symbol);
  const ticker = previous?.yahoo_symbol || symbol;
  if (!previous && !opts.register) throw new Error("missing projected instrument: " + symbol);
  let snapshotId: number | undefined;
  try {
    assertProviderIdentity(db, symbol, ticker);
    const evidence: InvestingEvidence = { queries: [], responses: [] };
    const snapshot = await investingSnapshot(ticker, evidence, opts.signal);
    opts.signal?.throwIfAborted();
    if (!snapshot) throw new Error("Missing Investing snapshot for " + symbol);
    snapshotId = withSqliteTransaction(db, () => {
      checkIdentity(db, symbol, ticker, snapshot);
      const current = lookupInstrument(db, symbol);
      if (previous && previous.id !== current?.id) throw new Error("Investing instrument ID changed for " + symbol);
      return archiveSnapshot(db, "investing", "snapshot", symbol, {
        symbol: ticker, queries: evidence.queries, currencyPolicy: "reported-only",
        instrumentId: current?.id, register: !current && opts.register === true,
      }, "[" + evidence.responses.join(",") + "]", snapshot);
    });
    return projectInvestingSnapshot(db, symbol, snapshotId);
  } catch (error) {
    opts.signal?.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[${symbol}] investingSnapshot failed: ${message}`);
    const components: Record<string, SyncComponentResult> = {
      investingSnapshot: { status: "failed", error: message },
      profile: snapshotId == null ? { status: "skipped" } : { status: "failed", error: message },
    };
    return { symbol, snapshotId, status: summarizeSyncStatus(components), components, warnings: [`investingSnapshot: ${message}`] };
  }
}

export interface BatchSyncItemResult {
  symbol: string;
  status: SyncStatus;
  error?: string;
}

// ── sector data (GICS sector ETFs + top holdings) ──────────────

interface SectorRow {
  sector_code: string;
  name: string;
  etf_symbol: string;
  is_benchmark: number;
  instrument_id: number | null;
}

export function shouldSyncSectorMembers(opts: { members?: boolean } = {}): boolean {
  return opts.members !== false;
}

export interface SectorSyncResult {
  runId?: string;
  sector_code: string;
  name: string;
  bars: number;
  members: number;
  status: SyncStatus;
  components: Record<string, SyncComponentResult>;
  warnings: string[];
}

export interface SectorBatchSyncResult {
  status: SyncStatus;
  sectors: SectorSyncResult[];
  warnings: string[];
}

/** Sync a single sector ETF: quote ratios + incremental bars + optional top holdings -> sector_members. */
async function syncSectorEtf(
  sector: SectorRow,
  opts: { members: boolean }
): Promise<Omit<SectorSyncResult, "sector_code" | "name">> {
  const { execute } = await import("./yahoo-command.js");
  const { resolveTargets } = await import("./yahoo-sync-mode.js");
  const [target] = resolveTargets(process.env.YAHOO_STOCK_MCP_SQLITE_PATH, [sector.etf_symbol], "all");
  const from = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const result = await execute({
    symbols: [target.yahooSymbol], datasets: ["chart", "summary"], depth: 1, includeDiscovery: false,
    strategy: "incremental", outputs: ["standard"],
  }, { stockChart: { from, sector: {code: sector.sector_code, members: opts.members} } });
  const db = await sqliteDatabase();
  const linked = db.prepare("SELECT instrument_id FROM sectors WHERE sector_code=?").get(sector.sector_code);
  const bars = db.prepare("SELECT count(*) n FROM daily_bars WHERE instrument_id=? AND source='yahoo' AND trade_date>=?")
    .get(linked?.instrument_id ?? null, from)?.n ?? 0;
  const members = opts.members ? db.prepare("SELECT count(*) n FROM sector_members WHERE sector_code=? AND source='yahoo'")
    .get(sector.sector_code)?.n ?? 0 : 0;
  const components: Record<string, SyncComponentResult> = {};
  for (const [component, dataset] of [["bars", "chart"], ["yahooSummary", "summary"]]) {
    const status = db.prepare("SELECT status FROM yahoo_tasks WHERE run_id=? AND dataset=?").get(result.id, dataset);
    components[component] = {status: status?.status === "complete" ? "ok" : "failed"};
  }
  components.members = {status: !opts.members ? "skipped" : members && result.exitCode === 0 ? "ok" : "failed"};
  return {
    runId: result.id, bars: Number(bars), members: Number(members), components,
    status: result.exitCode === 0 ? "success" : result.exitCode === 2 ? "partial" : "failed",
    warnings: result.parts.flatMap(p => p.reasons ?? []),
  };
}

export async function syncSectors(opts: { members?: boolean } = {}): Promise<SectorBatchSyncResult> {
  const db = await sqliteDatabase();
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema LIMIT 1").get()) {
    const { initSqliteSchema } = await import("../storage/migrations.js");
    initSqliteSchema({ db, path: sqlitePath(), close: () => db.close() });
  }
  // Seed atomically. Even a single configured ETF is a complete user selection.
  db.exec(`WITH defaults(symbol, name, benchmark) AS (VALUES
    ('XLB', 'Materials', 0),
    ('XLC', 'Communication Services', 0),
    ('XLE', 'Energy', 0),
    ('XLF', 'Financials', 0),
    ('XLI', 'Industrials', 0),
    ('XLK', 'Technology', 0),
    ('XLP', 'Consumer Staples', 0),
    ('XLRE', 'Real Estate', 0),
    ('XLU', 'Utilities', 0),
    ('XLV', 'Health Care', 0),
    ('XLY', 'Consumer Discretionary', 0),
    ('SPY', 'S&P 500 (benchmark)', 1)
  )
  INSERT INTO sectors (sector_code, name, etf_symbol, is_benchmark)
  SELECT symbol, name, symbol, benchmark FROM defaults WHERE NOT EXISTS (SELECT 1 FROM sectors)`);
  const rows = await query<SectorRow[]>(
    "SELECT sector_code, name, etf_symbol, is_benchmark, instrument_id FROM sectors ORDER BY is_benchmark, sector_code"
  );
  const sectors: SectorSyncResult[] = [];
  const warnings: string[] = [];
  const members = shouldSyncSectorMembers(opts);

  for (const s of rows) {
    try {
      const r = await syncSectorEtf(s, { members });
      sectors.push({ sector_code: s.sector_code, name: s.name, ...r });
      warnings.push(...r.warnings.map((warning) => `sector.${s.sector_code}: ${warning}`));
      console.error(
        `[sector:${s.sector_code}] status=${r.status} etf=${s.etf_symbol} bars=${r.bars} members=${r.members}`
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const warning = `setup: ${message}`;
      console.error(`[sector:${s.sector_code}] status=failed sync failed: ${message}`);
      sectors.push({
        sector_code: s.sector_code,
        name: s.name,
        bars: 0,
        members: 0,
        status: "failed",
        components: { setup: { status: "failed", error: message } },
        warnings: [warning],
      });
      warnings.push(`sector.${s.sector_code}: ${warning}`);
    }
  }

  return {
    status: summarizeBatchSyncStatus(sectors.map((sector) => sector.status)),
    sectors,
    warnings,
  };
}
