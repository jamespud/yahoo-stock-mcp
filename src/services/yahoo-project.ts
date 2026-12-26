import { quantizeForColumn } from "../storage/quantize.js";
import { config } from "../config.js";
import { priorityMergeClause, priorityReplaceClause } from "../storage/upsert.js";
import type { SqliteConnection } from "../storage/database.js";
import { withSqliteTransaction } from "../storage/sqlite.js";
import { freezeInput, type InputManifest } from "../storage/yahoo-input.js";
import { readCaptureBody } from "../storage/yahoo-objects.js";
import { isDiagnostic, YAHOO_CHART_INTERVALS } from "../providers/yahoo-catalog.js";
import { makeTask, type Capture } from "../providers/yahoo-contracts.js";
import { matchesDataId, seriesIdentity } from "../providers/yahoo-observations.js";
import { isValidIsoDate } from "../validation.js";
import { closingPrint, intradayCheck, IntradayGaps, regularPeriods } from "./yahoo-intraday.js";
import { businessError, isClosedDailyBar } from "./yahoo-validation.js";
import { parseSeriesBody, seriesEntityKey, seriesValueText } from "./yahoo-backfill.js";
import { captureSource, isTrustedVersion, readVersions, recordVersion, statementAmount, statementWinner, statementVersions } from "./yahoo-quality.js";
import {
  classifyYahooFinancialStatement,
  parseYahooFundamentalsResponse,
  parseYahooNews,
  extractCalendarEvents,
  extractDividendsFromSummary,
  extractEarningsTrend,
  extractFundHolders,
  extractHolderBreakdown,
  extractInsiderTransactions,
  extractInstitutionalHolders,
  extractRatiosFromSummary,
  extractRecommendationTrend,
  extractShortInterest,
  extractTopHoldings,
  extractUpgradeDowngrades,
  yahooNum,
} from "../providers/yahoo.js";

export interface ProjectionResult {
  id: string;
  status: "complete" | "limited" | "paused" | "failed";
  required: boolean;
  reasons: string[];
}

function numericText(value: unknown): string | null {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}

type InstrumentWriter = (symbol: string, profile?: Record<string, any>) => number;

// A cached primary Investing refresh may predate Yahoo recovery.
function profileValue(column: string) {
  if (config.primaryProvider !== "investing") return `COALESCE(?, ${column})`;
  if (column === "name") return "COALESCE(NULLIF(name, symbol), ?, name)";
  return `COALESCE(${column}, ?)`;
}

function bindInstruments(
  db: SqliteConnection["db"], scopes: Set<string>, expectedInstrumentId?: number
) {
  // A local ticker is a Yahoo identifier only when it has no override.
  // Keep both indexed lookups and the columns' NOCASE comparison.
  const lookup = db.prepare(`
    SELECT id FROM instruments
    WHERE yahoo_symbol = ? OR (symbol = ? AND (yahoo_symbol IS NULL OR yahoo_symbol = ''))
    LIMIT 2`);
  const occupied = db.prepare("SELECT 1 FROM instruments WHERE symbol = ?");
  function resolve(symbol: string, expected?: number) {
    const matches = lookup.all(symbol, symbol);
    if (matches.length > 1) throw new Error(`ambiguous Yahoo mapping for ${symbol}`);
    const id = matches.length ? Number(matches[0].id) : undefined;
    if (expected !== undefined && id !== expected) {
      throw new Error(`Yahoo mapping mismatch for ${symbol}: expected instrument ${expected}, found ${id ?? "none"}`);
    }
    if (id === undefined && occupied.get(symbol)) {
      throw new Error(`Yahoo mapping conflict: local symbol ${symbol} tracks a different Yahoo symbol`);
    }
    return id;
  }

  // Check the whole selection before writing, then recheck inside each
  // transaction after asynchronous body reads, including deferred statements.
  const targets = new Map<string, number | undefined>();
  for (const scope of scopes) {
    if (!scope.startsWith("symbol:")) {
      if (expectedInstrumentId !== undefined) throw new Error(`Yahoo mapping mismatch for ${scope}`);
      continue;
    }
    const symbol = scope.slice(7).toUpperCase();
    targets.set(symbol, resolve(symbol, expectedInstrumentId));
  }

  function existing(symbol: string) {
    const normalized = symbol.trim().toUpperCase();
    if (!targets.has(normalized)) throw new Error(`unexpected Yahoo symbol ${normalized}`);
    return resolve(normalized, targets.get(normalized));
  }
  const write: InstrumentWriter = (symbol, profile = {}) => {
    const normalized = symbol.trim().toUpperCase();
    const id = existing(normalized);
    const name = profile.longName ?? profile.shortName ?? profile.name ?? null;
    const exchange = profile.fullExchangeName ?? profile.exchange ?? null;
    if (id !== undefined) {
      if (name || exchange) {
        db.prepare(
          `UPDATE instruments SET
             name = ${profileValue("name")},
             exchange = ${profileValue("exchange")}, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(name, exchange, id);
      }
      targets.set(normalized, id);
      return id;
    }
    const inserted = db.prepare(
      `INSERT INTO instruments(symbol,name,exchange,currency,yahoo_symbol)
       VALUES (?,?,?,?,?)`
    ).run(normalized, name ?? normalized, exchange, null, normalized);
    const created = Number(inserted.lastInsertRowid);
    targets.set(normalized, created);
    return created;
  };
  return Object.assign(write, { existing });
}

function marketSeconds(value: unknown, observedAt: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value * 1000 <= observedAt
    ? value : null;
}

// Bars share the instrument currency. Check both receipt and trading dates
// before relabeling them. For competing quotes, compare market clocks first
// so that replaying a chart after a delayed quote yields the same result.
function updateCurrency(
  db: SqliteConnection["db"], instrumentId: number, currency: string | undefined,
  observedAt: number, marketTime: number | null,
): boolean {
  if (!currency) return true;
  const current = db.prepare("SELECT currency FROM instruments WHERE id=?").get(instrumentId)?.currency;
  if (current === currency) return true;
  const saved = db.prepare(`UPDATE instruments SET currency=$currency, updated_at=CURRENT_TIMESTAMP
    WHERE id=$id AND (currency IS NULL OR (
      NOT EXISTS (SELECT 1 FROM daily_bars WHERE instrument_id=$id
        AND (yahoo_observed_at_ms>$received OR $market IS NULL OR trade_date>date($market,'unixepoch')))
      AND NOT EXISTS (SELECT 1 FROM intraday_bars WHERE instrument_id=$id
        AND (yahoo_observed_at_ms>$received OR $market IS NULL OR ts>datetime($market,'unixepoch')))
      AND NOT EXISTS (SELECT 1 FROM sync_state WHERE instrument_id=$id AND yahoo_quote_json IS NOT NULL
        AND CASE WHEN json_extract(yahoo_quote_json,'$.marketTime') IS NULL
          THEN json_extract(yahoo_quote_json,'$.observedAt')>$iso
          ELSE json_extract(yahoo_quote_json,'$.marketTime')>COALESCE($market,0) END)
    ))`).run({
      $currency: currency, $id: instrumentId, $received: observedAt,
      $market: marketTime, $iso: new Date(observedAt).toISOString(),
    });
  if (!saved.changes) return false;
  // Only the derived snapshot is invalidated. The original quote stays in the archive.
  db.prepare(`UPDATE sync_state SET yahoo_quote_json=NULL, last_quote_at=NULL
    WHERE instrument_id=? AND json_extract(yahoo_quote_json,'$.currency')<>?`).run(instrumentId, currency);
  return true;
}

interface QuoteEvidence {
  runId: string;
  captureId: string;
  observedAt: string;
  marketTime: number | null;
}

interface QuoteSnapshot extends QuoteEvidence {
  source: "yahoo";
  price: number | null;
  currency: string | null;
  bid: number | null;
  ask: number | null;
  bidEvidence?: QuoteEvidence;
  askEvidence?: QuoteEvidence;
}

function newerQuote(next: QuoteEvidence, previous: QuoteEvidence): boolean {
  return next.observedAt > previous.observedAt &&
    (previous.marketTime == null || (next.marketTime != null && next.marketTime >= previous.marketTime));
}

// Top-level evidence belongs to the trade, or the latest book update until
// a trade is known. A partial update must not relabel an older field.
function mergeQuote(previous: QuoteSnapshot | null, next: QuoteEvidence, quote: any): QuoteSnapshot | null {
  const price = [quote.regularMarketPrice, quote.price].find(Number.isFinite);
  const trade = price != null && (previous?.price == null || newerQuote(next, previous));
  const currency = quote.currency ?? previous?.currency ?? null;
  const changedCurrency = previous?.currency != null && previous.currency !== currency;
  if (changedCurrency && !trade) return null;

  const snapshot: QuoteSnapshot = previous && !changedCurrency ? { ...previous } :
    { source: "yahoo", ...next, currency, price: null, bid: null, ask: null };
  if (trade) Object.assign(snapshot, next, { price, currency });
  let changed = trade;
  for (const side of ["bid", "ask"] as const) {
    const key = side === "bid" ? "bidEvidence" : "askEvidence";
    // Older snapshots used one receipt for all three values.
    if (previous && snapshot[side] != null && !snapshot[key]) {
      const { runId, captureId, observedAt, marketTime } = previous;
      snapshot[key] = { runId, captureId, observedAt, marketTime };
    }
    if (!Number.isFinite(quote[side])) continue;
    const prior = snapshot[key];
    if (prior && !newerQuote(next, prior)) continue;
    if (!prior && previous && (next.observedAt <= previous.observedAt ||
        (next.marketTime != null && previous.marketTime != null && next.marketTime < previous.marketTime))) continue;
    snapshot[side] = quote[side];
    snapshot[key] = next;
    changed = true;
  }
  if (!changed) return null;
  if (snapshot.price == null && next.observedAt >= snapshot.observedAt) Object.assign(snapshot, next, { currency });
  return snapshot;
}

function projectQuote(db: SqliteConnection["db"], data: any, capture: Capture, runId: string, instrument: InstrumentWriter): boolean {
  const quote = data?.quoteResponse?.result?.[0];
  if (!quote || typeof quote.symbol !== "string" || !quote.symbol.trim()) return false;
  const observedAt = Date.parse(capture.fetchedAt);
  const id = instrument(quote.symbol);
  const next: QuoteEvidence = {
    runId, captureId: capture.id, observedAt: new Date(observedAt).toISOString(),
    marketTime: marketSeconds(quote.regularMarketTime, observedAt),
  };
  // projectCapture holds a SQLite write transaction through this read, merge and receipt.
  const stored = db.prepare("SELECT yahoo_quote_json FROM sync_state WHERE instrument_id=?").get(id);
  const previous: QuoteSnapshot | null = stored?.yahoo_quote_json ? JSON.parse(String(stored.yahoo_quote_json)) : null;
  const snapshot = mergeQuote(previous, next, quote);
  if (!snapshot) return true;
  if (!updateCurrency(db, id, snapshot.currency ?? undefined, observedAt, next.marketTime)) return true;
  db.prepare(
    `INSERT INTO sync_state(instrument_id,last_quote_at,yahoo_quote_json)
     VALUES (?, datetime(? / 1000, 'unixepoch'), ?)
     ON CONFLICT(instrument_id) DO UPDATE SET
       last_quote_at=MAX(COALESCE(sync_state.last_quote_at,''),excluded.last_quote_at),
       yahoo_quote_json=excluded.yahoo_quote_json, updated_at=CURRENT_TIMESTAMP`
  ).run(id, observedAt, JSON.stringify(snapshot));
  instrument(quote.symbol, {
    longName: quote.longName,
    shortName: quote.shortName,
    fullExchangeName: quote.fullExchangeName,
  });
  return true;
}

function projectSummary(db: SqliteConnection["db"], data: any, capture: Capture, instrument: InstrumentWriter, runId: string): boolean {
  const result = data?.quoteSummary?.result?.[0];
  const symbol = result?.price?.symbol ?? result?.quoteType?.symbol;
  if (typeof symbol !== "string" || !symbol.trim()) return false;
  if (symbol.toUpperCase() !== capture.scopeKey.slice(7).toUpperCase()) return false;
  if (result.quoteType?.symbol != null && result.quoteType.symbol.toUpperCase() !== symbol.toUpperCase()) return false;
  const profile = result?.assetProfile ?? {};
  const id = instrument(symbol, {
    longName: result?.price?.longName,
    shortName: result?.price?.shortName,
    fullExchangeName: result?.price?.exchangeName,
  });
  const observedAt = Date.parse(capture.fetchedAt);
  updateCurrency(db, id, result.price?.currency, observedAt,
    marketSeconds(result.price?.regularMarketTime, observedAt));
  const sector = db.prepare("SELECT json_extract(calendar_json, '$.stock.sector') AS target FROM yahoo_runs WHERE id=?").get(runId);
  if (sector?.target) {
    const target = JSON.parse(String(sector.target));
    const linked = db.prepare(`UPDATE sectors SET instrument_id=? WHERE sector_code=?
      AND etf_symbol IN (SELECT symbol FROM instruments WHERE id=? UNION SELECT yahoo_symbol FROM instruments WHERE id=?)`)
      .run(id, target.code, id, id);
    if (!linked.changes) throw new Error("sector ETF mapping changed");
    if (target.members) {
      const members = extractTopHoldings(result);
      if (!members.length || members.length !== result.topHoldings.holdings.length)
        throw new Error("missing or incomplete ETF holdings");
      db.prepare("DELETE FROM sector_members WHERE sector_code=? AND source='yahoo'").run(target.code);
      const insert = db.prepare("INSERT INTO sector_members(sector_code,symbol,name,weight,source) VALUES(?,?,?,?,'yahoo')");
      for (const member of members) insert.run(target.code, member.symbol, member.name,
        quantizeForColumn("sector_members", "weight", member.weight) as string | null);
    }
  }
  db.prepare(
    `UPDATE instruments SET sector = ${profileValue("sector")}, industry = ${profileValue("industry")},
       business_summary = ${profileValue("business_summary")}, employees = ${profileValue("employees")},
       website = ${profileValue("website")}, street_address = ${profileValue("street_address")},
       city = ${profileValue("city")}, country = ${profileValue("country")}, phone = ${profileValue("phone")}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
  ).run(
    profile.sector ?? null,
    profile.industry ?? null,
    profile.longBusinessSummary ?? null,
    yahooNum(profile.fullTimeEmployees),
    profile.website ?? null, profile.address1 ?? null, profile.city ?? null, profile.country ?? null, profile.phone ?? null,
    id
  );
  const asOf = capture.fetchedAt.slice(0, 10);
  const ratios = priorityReplaceClause(config.primaryProvider, "ratios", ["value"]);
  for (const ratio of extractRatiosFromSummary(result, symbol, asOf)) {
    if (ratio.value == null || !Number.isFinite(ratio.value)) continue;
    db.prepare(
      `INSERT INTO ratios(instrument_id,metric,as_of,value,source) VALUES (?,?,?,?,?)
       ON CONFLICT(instrument_id,metric,as_of) DO UPDATE SET ${ratios.sql}`
    ).run(id, ratio.metric, ratio.asOf, String(ratio.value), ratio.source, ...ratios.params);
  }
  const dividends = priorityMergeClause(config.primaryProvider, "dividends", ["amount", "pay_date", "ttm_dividend", "yield_pct"]);
  for (const dividend of extractDividendsFromSummary(result)) {
    if (!Number.isFinite(dividend.amount)) continue;
    db.prepare(
      `INSERT INTO dividends(instrument_id,ex_date,amount,pay_date,ttm_dividend,yield_pct,source)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(instrument_id,ex_date) DO UPDATE SET ${dividends.sql}`
    ).run(
      id,
      dividend.exDate,
      String(dividend.amount),
      dividend.payDate,
      numericText(dividend.ttmDividend),
      numericText(dividend.yieldPct),
      dividend.source,
      ...dividends.params
    );
  }
  const fd = result?.financialData ?? {};
  if (yahooNum(fd.targetMeanPrice) != null) {
    db.prepare(
      `INSERT OR REPLACE INTO analyst_forecasts
       (instrument_id,as_of,consensus,n_buy,n_hold,n_sell,n_estimates,target_high,target_low,target_mean,source)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id,
      capture.fetchedAt.slice(0, 19).replace("T", " "),
      fd.recommendationKey ?? null,
      null,
      null,
      null,
      yahooNum(fd.numberOfAnalystOpinions),
      yahooNum(fd.targetHighPrice)?.toString() ?? null,
      yahooNum(fd.targetLowPrice)?.toString() ?? null,
      yahooNum(fd.targetMeanPrice)?.toString() ?? null,
      "yahoo"
    );
  }
  for (const holder of extractInstitutionalHolders(result).slice(0, 30)) {
    db.prepare(
      `INSERT INTO holders
       (instrument_id,holding_date,owner_name,shares_held,percent_of_shares,percent_of_portfolio,shares_changed,total_value,source)
       VALUES (?,?,?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,holding_date,owner_name,source) DO UPDATE SET
         shares_held=excluded.shares_held, percent_of_shares=excluded.percent_of_shares,
         percent_of_portfolio=excluded.percent_of_portfolio, shares_changed=excluded.shares_changed,
         total_value=excluded.total_value`
    ).run(
      id,
      holder.holdingDate,
      holder.ownerName,
      holder.sharesHeld == null ? null : String(holder.sharesHeld),
      holder.percentOfShares == null ? null : String(holder.percentOfShares),
      holder.percentOfPortfolio == null ? null : String(holder.percentOfPortfolio),
      holder.sharesChanged == null ? null : String(holder.sharesChanged),
      holder.totalValue == null ? null : String(holder.totalValue)
    );
  }
  const events = priorityMergeClause(config.primaryProvider, "company_events", ["event_date", "details"]);
  for (const event of extractCalendarEvents(result)) {
    db.prepare(
      `INSERT INTO company_events(instrument_id,event_type,event_date,details,source)
       VALUES (?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,event_type) DO UPDATE SET ${events.sql}`
    ).run(id, event.eventType, event.eventDate, event.details ?? null, ...events.params);
  }
  const shortInterest = extractShortInterest(result);
  if (shortInterest) {
    db.prepare(
      `INSERT INTO short_interest
       (instrument_id,as_of,shares_short,shares_short_prior_month,short_ratio,short_percent_of_float,shares_percent_shares_out,short_date,source)
       VALUES (?,?,?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,as_of,source) DO UPDATE SET
         shares_short=excluded.shares_short, shares_short_prior_month=excluded.shares_short_prior_month,
         short_ratio=excluded.short_ratio, short_percent_of_float=excluded.short_percent_of_float,
         shares_percent_shares_out=excluded.shares_percent_shares_out, short_date=excluded.short_date`
    ).run(id, shortInterest.asOf, shortInterest.sharesShort, shortInterest.sharesShortPriorMonth, shortInterest.shortRatio,
      shortInterest.shortPercentOfFloat, shortInterest.sharesPercentSharesOut, shortInterest.shortDate);
  }
  const breakdown = extractHolderBreakdown(result);
  if (breakdown) {
    breakdown.asOf = asOf;
    db.prepare(
      `INSERT INTO holder_breakdown
       (instrument_id,as_of,insiders_percent,institutions_percent,institutions_float_percent,institutions_count,source)
       VALUES (?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,as_of,source) DO UPDATE SET
         insiders_percent=excluded.insiders_percent, institutions_percent=excluded.institutions_percent,
         institutions_float_percent=excluded.institutions_float_percent, institutions_count=excluded.institutions_count`
    ).run(id, breakdown.asOf, breakdown.insidersPercent, breakdown.institutionsPercent,
      breakdown.institutionsFloatPercent, breakdown.institutionsCount);
  }
  for (const insider of extractInsiderTransactions(result)) {
    db.prepare(
      `INSERT INTO insider_transactions
       (instrument_id,transaction_date,insider_name,title,transaction_text,shares,value,ownership,source)
       VALUES (?,?,?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,transaction_date,insider_name,transaction_text_key) DO UPDATE SET
         title=excluded.title, shares=excluded.shares, value=excluded.value, ownership=excluded.ownership`
    ).run(id, insider.transactionDate, insider.insiderName, insider.title, insider.transactionText,
      insider.shares, insider.value, insider.ownership);
  }
  for (const action of extractUpgradeDowngrades(result)) {
    db.prepare(
      `INSERT INTO analyst_actions
       (instrument_id,action_date,firm,from_grade,to_grade,action_type,price_target_action,current_price_target,prior_price_target,source)
       VALUES (?,?,?,?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,action_date,firm_key,to_grade_key,from_grade_key,action_type_key,price_target_action_key) DO UPDATE SET
         current_price_target=excluded.current_price_target, prior_price_target=excluded.prior_price_target`
    ).run(id, action.actionDate, action.firm, action.fromGrade, action.toGrade, action.actionType,
      action.priceTargetAction, action.currentPriceTarget, action.priorPriceTarget);
  }
  for (const trend of extractEarningsTrend(result)) {
    db.prepare(
      `INSERT INTO earnings_trend
       (instrument_id,period_end,period_label,eps_estimate,eps_low,eps_high,eps_growth,revenue_estimate,revenue_growth,n_analysts,
        eps_current,eps_7d_ago,eps_30d_ago,eps_60d_ago,eps_90d_ago,up_7d,up_30d,down_7d,down_30d,source)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,period_end,source) DO UPDATE SET
         period_label=excluded.period_label, eps_estimate=excluded.eps_estimate, eps_low=excluded.eps_low,
         eps_high=excluded.eps_high, eps_growth=excluded.eps_growth, revenue_estimate=excluded.revenue_estimate,
         revenue_growth=excluded.revenue_growth, n_analysts=excluded.n_analysts, eps_current=excluded.eps_current,
         eps_7d_ago=excluded.eps_7d_ago, eps_30d_ago=excluded.eps_30d_ago, eps_60d_ago=excluded.eps_60d_ago,
         eps_90d_ago=excluded.eps_90d_ago, up_7d=excluded.up_7d, up_30d=excluded.up_30d,
         down_7d=excluded.down_7d, down_30d=excluded.down_30d`
    ).run(id, trend.periodEnd, trend.periodLabel, trend.epsEstimate, trend.epsLow, trend.epsHigh, trend.epsGrowth,
      trend.revenueEstimate, trend.revenueGrowth, trend.nAnalysts, trend.epsCurrent, trend.eps7dAgo, trend.eps30dAgo,
      trend.eps60dAgo, trend.eps90dAgo, trend.up7d, trend.up30d, trend.down7d, trend.down30d);
  }
  for (const trend of extractRecommendationTrend(result)) {
    db.prepare(
      `INSERT INTO recommendation_trend
       (instrument_id,period_label,strong_buy,buy,hold,sell,strong_sell,source)
       VALUES (?,?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,period_label,source) DO UPDATE SET
         strong_buy=excluded.strong_buy, buy=excluded.buy, hold=excluded.hold, sell=excluded.sell, strong_sell=excluded.strong_sell`
    ).run(id, trend.periodLabel, trend.strongBuy, trend.buy, trend.hold, trend.sell, trend.strongSell);
  }
  for (const fund of extractFundHolders(result)) {
    db.prepare(
      `INSERT INTO fund_holders
       (instrument_id,holding_date,owner_name,pct_held,position,value,pct_change,source)
       VALUES (?,?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,holding_date,owner_name,source) DO UPDATE SET
         pct_held=excluded.pct_held, position=excluded.position, value=excluded.value, pct_change=excluded.pct_change`
    ).run(id, fund.holdingDate, fund.ownerName, fund.pctHeld, fund.position, fund.value, fund.pctChange);
  }
  return true;
}

function timeWindow(query: Capture["query"]) {
  const { period1, period2 } = query;
  if (!/^\d+$/.test(period1) || !/^\d+$/.test(period2)) throw new Error("invalid Yahoo time window");
  const start = Number(period1);
  const end = Number(period2);
  if (start >= end || end > 253402300800) throw new Error("invalid Yahoo time window");
  return { start, end };
}

interface StatementObservation {
  field: ReturnType<typeof parseYahooFundamentalsResponse>[number];
  symbol: string;
  observedAt: number;
  value: string;
  source: ReturnType<typeof captureSource>;
  seriesKey: string;
  unit: string;
}

type StatementGroups = Map<string, StatementObservation[]>;

function collectFinancials(
  db: SqliteConnection["db"], runId: string, data: any, capture: Capture,
  ambiguous: ReadonlySet<string>, groups: StatementGroups
): boolean | null {
  const { start, end } = timeWindow(capture.query);
  const types = String(capture.query.type ?? "").split(",").filter(Boolean);
  if (!types.length || !Array.isArray(data?.timeseries?.result)) return false;
  // Template-only series (e.g. shares_out) have no standard statement column.
  const supported = types.filter(type => !ambiguous.has(type) && classifyYahooFinancialStatement(type));
  if (!supported.length) return null;
  const symbol = capture.scopeKey.slice(7).toUpperCase();
  const source = captureSource(db, runId, capture.id);
  const observedAt = Date.parse(capture.fetchedAt);
  let matched = false;
  const candidates: StatementObservation[] = [];
  for (const row of data.timeseries.result) {
    for (const type of supported) {
      if (!seriesIdentity(row, symbol, type)) continue;
      // Yahoo can return just meta for a mapped field alongside populated
      // archive-only series. This identifies the field but supplies no value.
      matched = true;
      if (!Object.hasOwn(row, type)) continue;
      if (!Array.isArray(row[type])) return false;
      // The standard parser otherwise defaults missing legacy currency to USD
      // and accepts a quarterly observation on an annual key.
      const items = row[type].filter((item: any) => {
        if (typeof item?.currencyCode !== "string" || !item.currencyCode.trim() ||
            typeof item.asOfDate !== "string" || !isValidIsoDate(item.asOfDate) || !matchesDataId(type, item)) return false;
        if (item.periodType != null && type.startsWith("annual") && item.periodType !== "12M") return false;
        if (item.periodType != null && type.startsWith("quarterly") && item.periodType !== "3M") return false;
        const time = Date.parse(item.asOfDate) / 1000;
        return time >= start && time < end;
      });
      // Parse separately so conflicting totals are retained for audit,
      // and precision comes from the very item that produced this field.
      for (const item of items) {
        const single = { timeseries: { result: [{ meta: row.meta, [type]: [item] }] } };
        for (const field of parseYahooFundamentalsResponse(single, [type], end)) {
          if (!Number.isFinite(field.value) || field.currency === "UNKNOWN") continue;
          const raw = field.valueBasis === "restated" ? item.restatedValue : item.reportedValue;
          const period = item.periodType ?? (type.startsWith("annual") ? "12M" : "3M");
          const seriesKey = seriesEntityKey(symbol, capture.path, type, item.asOfDate, period,
            field.currency, field.valueBasis ?? "reported", item.unit);
          candidates.push({ field, symbol, observedAt, value: seriesValueText(raw), source, seriesKey,
            unit: String(item.unit ?? "") });
        }
      }
    }
  }
  if (!matched) return false;
  for (const candidate of candidates) {
    const { field } = candidate;
    const key = [symbol, field.statementType, field.periodType, field.periodEnd, field.fieldName].join("|");
    const group = groups.get(key) ?? [];
    group.push(candidate);
    groups.set(key, group);
  }
  return candidates.length ? true : null;
}

function writeFinancials(db: SqliteConnection["db"], groups: StatementGroups, gaps: string[], instrument: ReturnType<typeof bindInstruments>) {
  const keep = priorityReplaceClause(config.primaryProvider, "financial_statements", ["value", "currency", "value_basis", "yahoo_version_id"]);
  const stmt = db.prepare(
    `INSERT INTO financial_statements
     (instrument_id,statement_type,period_type,period_end,field_name,value,currency,source,value_basis,yahoo_version_id)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(instrument_id,statement_type,period_type,period_end,field_name) DO UPDATE SET ${keep.sql}`
  );
  const incumbent = db.prepare(`SELECT id,yahoo_version_id,value,currency,value_basis FROM financial_statements
    WHERE instrument_id=? AND statement_type=? AND period_type=? AND period_end=? AND field_name=? AND source='yahoo'`);
  const ingested = db.prepare("SELECT 1 FROM yahoo_observations WHERE run_id=? AND symbol=? LIMIT 1");
  // Finish each statement's ledger before publishing any of its variants.
  // Overlapping pages may disagree even at different fetch times.
  for (const [statementKey, group] of groups) {
    for (const { field, observedAt, value, source, seriesKey, symbol, unit } of group) {
      const entityKey = [statementKey, field.valueBasis ?? "reported", field.currency.trim().toUpperCase()].join("|");
      // A single-capture replay may only see one side of a known conflict,
      // and earlier archive-only runs need not have a standard projection.
      const history = readVersions(db, seriesKey);
      const evidence = history.find(v => v.observedAt === observedAt && v.value === value &&
        v.source?.runId === source.runId && v.source.captureId === source.captureId &&
        v.source.digest === source.digest && v.source.seq === source.seq);
      const flags = [...(evidence?.flags ?? [])];
      // Older archives without any series ledger can still be rebuilt from
      // bodies. Missing evidence in a ledger-backed run must fail closed.
      if (field.valueBasis === "unknown" || (!evidence && (history.length || ingested.get(source.runId, symbol))))
        flags.push("unverified");
      recordVersion(db, {
        entityKey, source, projection: true, evidenceId: evidence?.id, observedAt, value: statementAmount(value, unit), flags,
        availableAt: evidence ? evidence.availableAt : observedAt,
        revision: evidence?.revision,
      });
    }
    const versions = statementVersions(db, statementKey);
    const { source, field, symbol } = group[0];
    const current = versions.filter(v => v.source?.runId === source.runId);
    if (current.some(v => v.flags.includes("conflict"))) gaps.push("financial conflict: " + statementKey);
    else if (current.some(v => !isTrustedVersion(v))) gaps.push("unconfirmed financial observation: " + statementKey);

    // Reconcile only previously projected observations. Archive-only values
    // are evidence for validation, never implicit authorization to publish.
    const winner = statementWinner(versions);
    const columns = [field.statementType, field.periodType, field.periodEnd, field.fieldName];
    // A failed replay may only repair the specific Yahoo value that lost
    // its evidence. Never withdraw an independent provider's statement.
    const id = instrument.existing(symbol);
    const row = id === undefined ? undefined : incumbent.get(id, ...columns);
    if (winner && row?.yahoo_version_id === winner.id && row.value === winner.value &&
        row.currency === winner.currency && row.value_basis === winner.basis) continue;
    if (winner?.source?.runId !== source.runId) {
      if (!row || !versions.some(v => !isTrustedVersion(v) && v.id === row.yahoo_version_id)) continue;
      if (!winner) {
        db.prepare("DELETE FROM financial_statements WHERE id=? AND source='yahoo'").run(row.id);
        continue;
      }
    }
    stmt.run(instrument(symbol), ...columns, winner.value, winner.currency, "yahoo", winner.basis, winner.id, ...keep.params);
  }
}

// A pre-fix extended capture may have written both regular and after-hours
// rows. Repair only its proven writes in the regular window being replayed.
// Preserve untracked rows and ambiguous same-millisecond observations.
function clearExtendedBars(
  db: SqliteConnection["db"], instrumentId: number, interval: string, start: number, end: number
) {
  db.prepare(`DELETE FROM intraday_bars
    WHERE instrument_id=? AND bar_interval=? AND source='yahoo'
      AND ts>=datetime(?,'unixepoch') AND ts<datetime(?,'unixepoch')
      AND yahoo_observed_at_ms IN (
        SELECT round(unixepoch(c.fetched_at,'subsec')*1000) AS observed
        FROM yahoo_projection_receipts p JOIN yahoo_captures c
          ON c.run_id=p.run_id AND c.id=p.capture_id AND c.digest=p.digest
        WHERE p.instrument_id=? AND c.dataset='chart' AND json_extract(c.query_json,'$.interval')=?
        GROUP BY observed
        HAVING min(c.variant LIKE '%:extended:%' OR
          coalesce(json_extract(c.query_json,'$.includePrePost'),'false')='true')=1
      )`).run(instrumentId, interval, start, end, instrumentId, interval);
}

function projectChart(
  db: SqliteConnection["db"], data: any, capture: Capture, instrument: InstrumentWriter,
  runId: string, gaps: IntradayGaps, skipped?: ReadonlySet<number>, allowed?: ReadonlySet<number>
): boolean | null {
  const { interval } = capture.query;
  if (!YAHOO_CHART_INTERVALS.some(value => value === interval)) return false;
  // intraday_bars has no session key. Extended captures include regular bars too.
  if (capture.query.includePrePost === "true" || capture.variant.includes(":extended:")) return null;
  // Multi-day aggregates have no interval key in daily_bars. Keep them in the archive.
  if (["5d", "1wk", "1mo", "3mo"].includes(interval)) return null;
  const daily = interval === "1d";
  const { start, end } = timeWindow(capture.query);
  const result = data.chart.result[0];
  const quotes = result.indicators.quote[0];
  if (!Array.isArray(quotes.close)) return false;
  const adj = result.indicators.adjclose?.[0]?.adjclose;
  const observedAt = Date.parse(capture.fetchedAt);
  const periods = daily ? [] : regularPeriods(result.meta);
  const check = interval === "1m" || interval === "5m" ? intradayCheck(db, runId, capture, result, periods, gaps) : null;
  const insert = db.prepare(daily
    ? `INSERT INTO daily_bars(instrument_id,trade_date,open,high,low,close,adj_close,volume,source,yahoo_observed_at_ms)
       VALUES (?,?,?,?,?,?,?,?, 'yahoo',?)
       ON CONFLICT(instrument_id,trade_date,source) DO UPDATE SET
         open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
         adj_close=excluded.adj_close, volume=excluded.volume, yahoo_observed_at_ms=excluded.yahoo_observed_at_ms
       WHERE daily_bars.yahoo_observed_at_ms IS NULL OR excluded.yahoo_observed_at_ms > daily_bars.yahoo_observed_at_ms`
    : `INSERT INTO intraday_bars(instrument_id,ts,bar_interval,open,high,low,close,volume,source,yahoo_observed_at_ms)
       VALUES (?,?,?,?,?,?,?,?, 'yahoo',?)
       ON CONFLICT(instrument_id,bar_interval,ts) DO UPDATE SET
         open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close, volume=excluded.volume,
         yahoo_observed_at_ms=excluded.yahoo_observed_at_ms
       WHERE intraday_bars.yahoo_observed_at_ms IS NULL OR excluded.yahoo_observed_at_ms > intraday_bars.yahoo_observed_at_ms`);
  let instrumentId: number | undefined;
  let latestBar: number | undefined;
  for (const [i, ts] of result.timestamp.entries()) {
    if (!Number.isSafeInteger(ts) || ts < start || ts >= end) continue;
    if (skipped?.has(i) || (allowed && !allowed.has(ts))) continue;
    if (daily && !isClosedDailyBar(result.meta, ts, capture.fetchedAt)) continue;
    const close = numericText(quotes.close[i]);
    if (close === null) continue;
    const iso = new Date(ts * 1000).toISOString();
    const open = numericText(quotes.open?.[i]);
    const high = numericText(quotes.high?.[i]);
    const low = numericText(quotes.low?.[i]);
    const volume = Number.isSafeInteger(quotes.volume?.[i]) && quotes.volume[i] >= 0 ? quotes.volume[i] : null;
    if (instrumentId == null) {
      instrumentId = instrument(result.meta.symbol);
      if (!daily && !allowed) clearExtendedBars(db, instrumentId, interval, start, end);
    }
    const timestamp = iso.slice(0, 19).replace("T", " ");
    if (closingPrint(periods, ts)) {
      // Repair only a previous projection of this closing print on replay.
      db.prepare(`DELETE FROM intraday_bars WHERE instrument_id=? AND bar_interval=? AND ts=?
        AND source='yahoo' AND yahoo_observed_at_ms=?`).run(instrumentId, interval, timestamp, observedAt);
      continue;
    }
    check?.record(instrumentId, timestamp, ts, [quotes.open?.[i] ?? null, quotes.high?.[i] ?? null,
      quotes.low?.[i] ?? null, quotes.close[i], volume]);
    if (interval === "5m") continue;
    const saved = daily
      ? insert.run(instrumentId, iso.slice(0, 10), open, high, low, close, numericText(adj?.[i]), volume, observedAt)
      : insert.run(instrumentId, timestamp, interval, open, high, low, close, volume, observedAt);
    if (saved.changes) latestBar = Math.max(latestBar ?? ts, ts);
  }
  if (instrumentId == null) return false;
  latestBar = check?.finish(instrumentId, insert) ?? latestBar;
  if (latestBar == null) return true;
  updateCurrency(db, instrumentId, result.meta.currency, observedAt, latestBar);
  if (daily) {
    // Replaying an older window must not move the cursor back or retain a wall-clock timestamp.
    db.prepare(
      `INSERT INTO sync_state(instrument_id,last_bar_date,updated_at)
       SELECT ?, MAX(trade_date), CURRENT_TIMESTAMP FROM daily_bars WHERE instrument_id=?
       ON CONFLICT(instrument_id) DO UPDATE SET last_bar_date=excluded.last_bar_date, updated_at=CURRENT_TIMESTAMP`
    ).run(instrumentId, instrumentId);
  }
  return true;
}

function projectOptions(db: SqliteConnection["db"], data: any, observedAt: number, instrument: InstrumentWriter): boolean | null {
  const result = data.optionChain.result[0];
  if (!result.options.length) return null;
  if (result.strikes != null) {
    const reported = new Set<number>();
    for (const chain of result.options) {
      for (const leg of chain.calls) reported.add(leg.strike);
      for (const leg of chain.puts) reported.add(leg.strike);
    }
    if (!Array.isArray(result.strikes) || result.strikes.some((strike: number) => !reported.has(strike))) {
      throw new Error("incomplete Yahoo option strike coverage");
    }
  }
  const symbol = result.underlyingSymbol;
  const instrumentId = instrument(symbol);
  const legacy = db.prepare("SELECT yahoo_options_snapshot_ms FROM instruments WHERE id=?").get(instrumentId);
  if (legacy?.yahoo_options_snapshot_ms != null && Number(legacy.yahoo_options_snapshot_ms) >= observedAt) return true;
  // Replace one validated expiry atomically. Missing strikes must disappear,
  // and an older capture must never resurrect one of them.
  const newest = db.prepare(`SELECT MAX(yahoo_observed_at_ms) AS ms FROM options
    WHERE instrument_id=? AND expiration=? AND source='yahoo'`);
  const clear = db.prepare("DELETE FROM options WHERE instrument_id=? AND expiration=? AND source='yahoo'");
  for (const chain of result.options) {
    const expiration = new Date(Number(chain.expirationDate) * 1000).toISOString().slice(0, 10);
    const previous = newest.get(instrumentId, expiration)?.ms;
    if (previous != null && Number(previous) >= observedAt) continue;
    clear.run(instrumentId, expiration);
    for (const [optionType, legs] of [["CALL", chain.calls], ["PUT", chain.puts]] as const) {
      for (const leg of legs) {
        if ([leg.lastPrice, leg.bid, leg.ask, leg.impliedVolatility].some(value => value != null && !Number.isFinite(value)) ||
            [leg.volume, leg.openInterest].some(value => value != null && (!Number.isSafeInteger(value) || value < 0)) ||
            (leg.inTheMoney != null && typeof leg.inTheMoney !== "boolean")) {
          throw new Error("invalid option quote for " + leg.contractSymbol);
        }
        db.prepare(
          `INSERT INTO options
           (instrument_id,contract_symbol,expiration,option_type,strike,last_price,bid,ask,volume,open_interest,
            implied_vol,in_the_money,currency,source,updated_at,yahoo_observed_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'yahoo', CURRENT_TIMESTAMP, ?)`
        ).run(
          instrumentId,
          String(leg.contractSymbol),
          expiration,
          optionType,
          String(leg.strike),
          numericText(leg.lastPrice),
          numericText(leg.bid),
          numericText(leg.ask),
          Number.isFinite(leg.volume) ? Math.trunc(Number(leg.volume)) : null,
          Number.isFinite(leg.openInterest) ? Math.trunc(Number(leg.openInterest)) : null,
          numericText(leg.impliedVolatility),
          leg.inTheMoney == null ? null : Number(Boolean(leg.inTheMoney)),
          leg.currency ?? null,
          observedAt
        );
      }
    }
  }
  return true;
}

function projectNews(db: SqliteConnection["db"], data: any, capture: Capture, instrument: InstrumentWriter): boolean | null {
  if (!Array.isArray(data?.news) || !data.news.length) return null;
  const symbol = capture.scopeKey.startsWith("symbol:") ? capture.scopeKey.slice(7).toUpperCase() : null;
  const limit = Number(capture.query.newsCount);
  const news = parseYahooNews(data, symbol, Number.isSafeInteger(limit) && limit >= 0 ? limit : data.news.length);
  if (!news.length) return null;
  const instrumentId = symbol ? instrument(symbol) : null;
  for (const item of news) {
    const id = item.id.slice(0, 256);
    db.prepare(
      `INSERT INTO news_articles(id,symbols,title,link,publisher,published_at,news_type)
       VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,link=excluded.link,
       publisher=excluded.publisher,published_at=excluded.published_at,news_type=excluded.news_type`
    ).run(id, symbol, item.title, item.link, item.publisher, item.publishedAt, item.type);
    if (instrumentId != null) {
      db.prepare("INSERT OR IGNORE INTO instrument_news(instrument_id,news_id) VALUES (?,?)").run(instrumentId, id);
    }
  }
  return true;
}

function isPartialChart(row: any): boolean {
  return row.dataset === "chart" && row.task_status === "limited" && row.task_terminal === "partial-chart";
}

async function loadCapture(db: SqliteConnection["db"], runId: string, row: any) {
  const bodyText = (await readCaptureBody(db, runId, row.id)).toString("utf8");
  const capture: Capture = {
    id: row.id, taskKey: row.task_key, dataset: row.dataset, scopeKey: row.scope_key, variant: row.variant,
    method: row.method, host: row.host, path: row.path, query: JSON.parse(row.query_json), body: row.request_body,
    fetchedAt: row.fetched_at, status: row.http_status, contentType: row.content_type, byteLength: row.byte_length,
    digest: row.digest, bodyText, redactedPaths: JSON.parse(row.redacted_paths_json), leaves: [],
    dynamic: Boolean(row.dynamic), error: row.error,
  };
  return capture;
}

// Decode outside the write lock. The recheck only publishes complete pairs,
// in a single transaction with its run receipt.
export async function loadRecheckCharts(db: SqliteConnection["db"], runId: string) {
  const charts = [];
  for (const row of projectionInputs(db, runId, runId)) {
    if (row.http_status !== 200 || row.task_status !== "complete" || row.error) continue;
    const capture = await loadCapture(db, runId, row);
    const data = JSON.parse(capture.bodyText);
    const task = makeTask({
      dataset: capture.dataset, scopeKey: capture.scopeKey, variant: capture.variant,
      request: { method: capture.method, host: capture.host, path: capture.path, query: capture.query },
    });
    if (capture.dataset !== "chart" || !Number.isFinite(Date.parse(capture.fetchedAt)) ||
        businessError(task, capture, data)) throw new Error("invalid recheck chart");
    charts.push({capture, data});
  }
  return charts;
}

export function publishRecheckChart(
  db: SqliteConnection["db"], runId: string, id: number,
  chart: {capture: Capture; data: any}, allowed: Set<number>
) {
  const {capture, data} = chart;
  const instrument = bindInstruments(db, new Set([capture.scopeKey]), id);
  const digest = captureSource(db, runId, capture.id).digest;
  if (digest !== capture.digest ||
      !projectChart(db, data, capture, instrument, runId, new IntradayGaps(), undefined, allowed))
    throw new Error("cannot project recheck chart");
  db.prepare("INSERT INTO yahoo_projection_receipts(run_id,capture_id,digest,instrument_id) VALUES(?,?,?,?)")
    .run(runId, capture.id, digest, id);
}

// A null result means this archive item has no representation in the standard tables.
async function projectCapture(
  db: SqliteConnection["db"], runId: string, row: any, ambiguous: ReadonlySet<string>,
  groups: StatementGroups, instrument: InstrumentWriter, reuseProjected: boolean, gaps: string[], intradayGaps: IntradayGaps
): Promise<boolean | null> {
  if (row.error || row.http_status !== 200 || (row.task_status && row.task_status !== "complete" && !isPartialChart(row))) return false;
  const capture = await loadCapture(db, runId, row);
  const {bodyText} = capture;
  const financial = row.dataset === "series" || row.dataset === "statements";
  const data = financial ? parseSeriesBody(bodyText) : JSON.parse(bodyText);
  if (!data || data.error || data.finance?.error || data.chart?.error || data.quoteResponse?.error ||
      data.quoteSummary?.error || data.optionChain?.error || data.timeseries?.error) return false;
  if (!Number.isFinite(Date.parse(capture.fetchedAt))) return false;
  if (capture.dataset !== "search" && !/^symbol:\S+$/.test(capture.scopeKey)) return false;
  let skipped: ReadonlySet<number> | undefined;
  // Apply the collector's identity, granularity, module and option-chain checks on replay too.
  if (["quote", "summary", "chart", "options"].includes(capture.dataset)) {
    const task = makeTask({
      dataset: capture.dataset, scopeKey: capture.scopeKey, variant: capture.variant,
      request: { method: capture.method, host: capture.host, path: capture.path, query: capture.query },
    });
    const reason = businessError(task, capture, data);
    if (typeof reason === "string") throw new Error(reason);
    if (reason) {
      skipped = reason.skipped;
      gaps.push(reason.issue);
    } else if (isPartialChart(row)) return false;
  }
  if (financial) return collectFinancials(db, runId, data, capture, ambiguous, groups);
  const write = () => {
    switch (capture.dataset) {
      case "quote": return projectQuote(db, data, capture, runId, instrument);
      case "summary": return projectSummary(db, data, capture, instrument, runId);
      case "chart": return projectChart(db, data, capture, instrument, runId, intradayGaps, skipped);
      case "options": return projectOptions(db, data, Date.parse(capture.fetchedAt), instrument);
      case "search": return projectNews(db, data, capture, instrument);
      default: return null;
    }
  };
  return withSqliteTransaction(db, () => {
    if (!capture.scopeKey.startsWith("symbol:")) return write();
    // Keep body and identity validation on resume. Only suppress the duplicate write.
    const symbol = capture.scopeKey.slice(7);
    const digest = captureSource(db, runId, capture.id).digest;
    const receipt = reuseProjected && db.prepare(`SELECT instrument_id FROM yahoo_projection_receipts
      WHERE run_id=? AND capture_id=? AND digest=?`).get(runId, capture.id, digest);
    // A later minute capture can change an earlier verdict without changing its digest.
    const recheck = capture.dataset === "chart" && ["1m", "5m"].includes(capture.query.interval);
    if (receipt && !recheck && receipt.instrument_id === instrument(symbol)) return true;
    const result = write();
    if (result === true) {
      db.prepare(`INSERT OR REPLACE INTO yahoo_projection_receipts(run_id,capture_id,digest,instrument_id)
        VALUES(?,?,?,?)`).run(runId, capture.id, digest, instrument(symbol));
    }
    return result;
  });
}

function projectionInputs(db: SqliteConnection["db"], runId: string, scopeId: string) {
  const base = `SELECT c.*, t.status AS task_status, t.terminal AS task_terminal FROM yahoo_captures c
    LEFT JOIN yahoo_tasks t ON t.run_id=c.run_id AND t.task_key=c.task_key
    WHERE c.run_id=? AND c.dataset IN ('quote','summary','chart','options','search','series','statements')`;
  const direct = db.prepare(base + " AND c.id=?").get(runId, scopeId);
  if (direct) return [direct];
  // Preserve failed attempts for audit and explicit capture reads. Only a
  // later response to this exact task can supersede them in a scope replay.
  const select = base + ` AND (c.http_status<>0 OR NOT EXISTS (
    SELECT 1 FROM yahoo_captures newer
    JOIN yahoo_capture_refs n ON n.run_id=newer.run_id AND n.capture_id=newer.id
    JOIN yahoo_capture_refs old ON old.run_id=c.run_id AND old.capture_id=c.id
    WHERE newer.run_id=c.run_id AND newer.task_key=c.task_key
      AND newer.http_status>0 AND n.commit_index>old.commit_index
  ))`;
  if (scopeId === runId) {
    // Single-scope resumes can supply the run ID instead of the original universe key.
    const run = db.prepare("SELECT manifest_json FROM yahoo_runs WHERE id=?").get(runId);
    const manifest = JSON.parse(String(run?.manifest_json ?? "{}"));
    if (manifest.universe?.length !== 1) return db.prepare(select + " ORDER BY c.rowid").all(runId);
    scopeId = "universe:" + manifest.universe[0].toUpperCase();
  }
  if (scopeId.startsWith("query:")) {
    // The command key omits the region and language in the archived search key.
    return db.prepare(select + ` AND c.dataset='search' AND c.scope_key LIKE 'query:%'
      AND (c.scope_key=? OR json_extract(c.query_json,'$.q')=?) ORDER BY c.rowid`)
      .all(runId, scopeId, scopeId.slice(6));
  }
  if (scopeId.startsWith("universe:")) {
    // Directory captures and their symbol children have different scope keys.
    const market = scopeId.slice(9).toUpperCase();
    const version = db.prepare(
      `SELECT id FROM yahoo_member_versions WHERE run_id=? AND (scope_key=? OR (scope_key='members' AND matched>0))
       ORDER BY scope_key=? DESC, created_at DESC, rowid DESC LIMIT 1`
    ).get(runId, scopeId, scopeId);
    const clock = db.prepare("SELECT calendar_json FROM yahoo_runs WHERE id=?").get(runId);
    const pinned = JSON.parse(String(clock?.calendar_json ?? "{}")).refresh?.versions?.[market];
    if (version || pinned) {
      return db.prepare(select + ` AND c.scope_key IN (
        SELECT 'symbol:' || symbol FROM yahoo_members WHERE version_id=? AND market=? AND asset='EQUITY'
      ) ORDER BY c.rowid`).all(runId, version?.id ?? pinned, market);
    }
    // Older directories may only have the explicit symbol-seed task lineage.
    return db.prepare(select + ` AND c.scope_key IN (
      SELECT replace(seed.variant, '@' || ?, '') FROM yahoo_tasks seed
      JOIN yahoo_tasks parent ON parent.run_id=seed.run_id AND parent.task_key=seed.parent_key
      WHERE seed.run_id=? AND seed.dataset='symbol-seed' AND seed.status='complete'
        AND parent.dataset='screener' AND parent.status='complete' AND parent.scope_key=?
    ) ORDER BY c.rowid`).all(runId, market, runId, scopeId);
  }
  return db.prepare(select + " AND c.scope_key=? ORDER BY c.rowid").all(runId, scopeId);
}

export async function project(
  db: SqliteConnection["db"], runId: string, scopeId: string, expectedInstrumentId?: number, reuseProjected = false
): Promise<ProjectionResult> {
  if (db.prepare("SELECT 1 FROM yahoo_runs WHERE id=? AND json_type(calendar_json, '$.recheck')='object'").get(runId))
    return { id: scopeId, status: "failed", required: true, reasons: ["resume the paired intraday recheck instead"] };
  const captures = projectionInputs(db, runId, scopeId);
  if (!captures.length) {
    return { id: scopeId, status: "failed", required: true, reasons: [`missing Yahoo input object: ${runId}/${scopeId}`] };
  }
  let instrument: ReturnType<typeof bindInstruments>;
  try {
    instrument = bindInstruments(db, new Set(captures.map(row => String(row.scope_key))), expectedInstrumentId);
  } catch (error) {
    return { id: scopeId, status: "failed", required: true, reasons: [error instanceof Error ? error.message : String(error)] };
  }
  const ambiguous = new Set(db.prepare(
    "SELECT series_key FROM yahoo_field_mappings WHERE run_id=? AND ambiguous=1"
  ).all(runId).map(row => String(row.series_key)));
  const failures: string[] = [];
  const manifest = JSON.parse(String(db.prepare("SELECT manifest_json FROM yahoo_runs WHERE id=?").get(runId)?.manifest_json ?? "{}"));
  const gaps: string[] = [];
  const intradayGaps = new IntradayGaps();
  const groups: StatementGroups = new Map();
  let projected = false;
  for (const capture of captures) {
    const label = `${capture.dataset} capture ${capture.id}`;
    if (capture.task_status === "restricted" || (capture.task_status === "limited" && !isPartialChart(capture))) {
      if (!isDiagnostic(manifest, String(capture.dataset), String(capture.variant), JSON.parse(String(capture.query_json)).type))
        gaps.push(`${capture.task_status} ${label}`);
      continue;
    }
    try {
      const result = await projectCapture(db, runId, capture, ambiguous, groups, instrument, reuseProjected, gaps, intradayGaps);
      if (result === false) failures.push(`invalid ${label}`);
      if (result === true) projected = true;
    } catch (error: any) {
      failures.push(`${label}: ${error?.message ?? error}`);
    }
  }
  if (groups.size) {
    try {
      withSqliteTransaction(db, () => writeFinancials(db, groups, gaps, instrument));
    } catch (error: any) {
      failures.push("financial projection: " + (error?.message ?? error));
    }
  }
  gaps.push(...intradayGaps.report());
  if (!projected && !failures.length && !gaps.length) gaps.push("no standard business data to project");
  return {
    id: scopeId, required: true,
    status: failures.length ? "failed" : gaps.length ? "limited" : "complete",
    reasons: [...failures, ...gaps],
  };
}

export { freezeInput } from "../storage/yahoo-input.js";

export function freezeInputs(db: SqliteConnection["db"], runIds: string[]): InputManifest {
  return freezeInput(db, runIds);
}
