import { config } from "../config.js";
import { priorityMergeClause, priorityReplaceClause } from "../storage/upsert.js";
import type { SqliteConnection } from "../storage/database.js";
import { withSqliteTransaction } from "../storage/sqlite.js";
import { freezeInput, type InputManifest } from "../storage/yahoo-input.js";
import { readCaptureBody } from "../storage/yahoo-objects.js";
import { YAHOO_CHART_INTERVALS } from "../providers/yahoo-catalog.js";
import { makeTask, type Capture } from "../providers/yahoo-contracts.js";
import { matchesDataId, seriesIdentity } from "../providers/yahoo-observations.js";
import { isValidIsoDate } from "../validation.js";
import { businessError } from "./yahoo-validation.js";
import { readVersions, recordVersion } from "./yahoo-quality.js";
import {
  classifyYahooFinancialStatement,
  parseYahooFundamentalsResponse,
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

function ensureInstrument(db: SqliteConnection["db"], symbol: string, profile: Record<string, any> = {}): number {
  const normalized = symbol.trim().toUpperCase();
  const existing = db.prepare(
    "SELECT id FROM instruments WHERE symbol = ? OR yahoo_symbol = ? ORDER BY CASE WHEN symbol = ? THEN 0 ELSE 1 END LIMIT 1"
  ).get(normalized, normalized, normalized) as any;
  if (existing) {
    if (profile.longName || profile.shortName || profile.currency || profile.fullExchangeName) {
      db.prepare(
        `UPDATE instruments SET
           name = COALESCE(?, name), currency = COALESCE(?, currency),
           exchange = COALESCE(?, exchange), yahoo_symbol = COALESCE(?, yahoo_symbol),
           updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(
        profile.longName ?? profile.shortName ?? profile.name ?? null,
        profile.currency ?? null,
        profile.fullExchangeName ?? profile.exchange ?? null,
        normalized,
        existing.id
      );
    }
    return Number(existing.id);
  }
  const inserted = db.prepare(
    `INSERT INTO instruments(symbol,name,exchange,currency,yahoo_symbol)
     VALUES (?,?,?,?,?)`
  ).run(
    normalized,
    profile.longName ?? profile.shortName ?? profile.name ?? normalized,
    profile.fullExchangeName ?? profile.exchange ?? null,
    profile.currency ?? null,
    normalized
  );
  return Number(inserted.lastInsertRowid);
}

function projectQuote(db: SqliteConnection["db"], data: any): boolean {
  const quote = data?.quoteResponse?.result?.[0];
  if (!quote || typeof quote.symbol !== "string" || !quote.symbol.trim()) return false;
  const id = ensureInstrument(db, quote.symbol, {
    longName: quote.longName,
    shortName: quote.shortName,
    currency: quote.currency,
    fullExchangeName: quote.fullExchangeName,
  });
  db.prepare(
    `INSERT INTO sync_state(instrument_id,last_quote_at,updated_at)
     VALUES (?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT(instrument_id) DO UPDATE SET last_quote_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP`
  ).run(id);
  return true;
}

function projectSummary(db: SqliteConnection["db"], data: any, capture: Capture): boolean {
  const result = data?.quoteSummary?.result?.[0];
  const symbol = result?.price?.symbol ?? result?.quoteType?.symbol;
  if (typeof symbol !== "string" || !symbol.trim()) return false;
  if (symbol.toUpperCase() !== capture.scopeKey.slice(7).toUpperCase()) return false;
  if (result.quoteType?.symbol != null && result.quoteType.symbol.toUpperCase() !== symbol.toUpperCase()) return false;
  const profile = result?.assetProfile ?? {};
  const id = ensureInstrument(db, symbol, {
    longName: result?.price?.longName,
    shortName: result?.price?.shortName,
    currency: result?.price?.currency,
    fullExchangeName: result?.price?.exchangeName,
  });
  db.prepare(
    `UPDATE instruments SET sector = COALESCE(?, sector), industry = COALESCE(?, industry),
       business_summary = COALESCE(?, business_summary), employees = COALESCE(?, employees),
       website = COALESCE(?, website), updated_at = CURRENT_TIMESTAMP WHERE id = ?`
  ).run(
    profile.sector ?? null,
    profile.industry ?? null,
    profile.longBusinessSummary ?? null,
    Number.isFinite(profile.fullTimeEmployees) ? Number(profile.fullTimeEmployees) : null,
    profile.website ?? null,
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

function projectFinancials(
  db: SqliteConnection["db"], data: any, capture: Capture, ambiguous: ReadonlySet<string>
): boolean | null {
  const { start, end } = timeWindow(capture.query);
  const types = String(capture.query.type ?? "").split(",").filter(Boolean);
  if (!types.length || !Array.isArray(data?.timeseries?.result)) return false;
  // Template-only series (e.g. shares_out) have no standard statement column.
  const supported = types.filter(type => !ambiguous.has(type) && classifyYahooFinancialStatement(type));
  if (!supported.length) return null;
  const symbol = capture.scopeKey.slice(7).toUpperCase();
  const results = [];
  for (const row of data.timeseries.result) {
    for (const type of supported) {
      if (!seriesIdentity(row, symbol, type) || !Array.isArray(row[type])) continue;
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
      results.push({ meta: row.meta, [type]: items });
    }
  }
  if (!results.length) return false;
  const fields = parseYahooFundamentalsResponse({ timeseries: { result: results } }, supported, end)
    .filter(field => Number.isFinite(field.value) && field.currency !== "UNKNOWN");
  if (!fields.length) return null;
  const instrumentId = ensureInstrument(db, symbol);
  const keep = priorityReplaceClause(config.primaryProvider, "financial_statements", ["value", "currency", "value_basis"]);
  const stmt = db.prepare(
    `INSERT INTO financial_statements
     (instrument_id,statement_type,period_type,period_end,field_name,value,currency,source,value_basis)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(instrument_id,statement_type,period_type,period_end,field_name) DO UPDATE SET ${keep.sql}`
  );
  const observedAt = Date.parse(capture.fetchedAt);
  for (const field of fields) {
    const valueText = String(field.value);
    // Legacy statement keys only read reportedValue.raw.
    const basis = field.valueBasis ?? "reported";
    const entityKey = [symbol, field.statementType, field.periodType, field.periodEnd, field.fieldName, basis, field.currency].join("|");
    const existing = readVersions(db, entityKey);
    const sameTime = existing.some((version) => version.observedAt === observedAt && version.value !== valueText);
    recordVersion(db, {
      entityKey,
      observedAt,
      availableAt: observedAt,
      revision: capture.digest,
      value: valueText,
      flags: field.valueBasis === "unknown" ? ["unverified"] : [],
    });
    if (sameTime || existing.some(version => version.observedAt > observedAt)) continue;
    stmt.run(
      instrumentId,
      field.statementType,
      field.periodType,
      field.periodEnd,
      field.fieldName,
      valueText,
      field.currency,
      "yahoo",
      basis,
      ...keep.params
    );
  }
  return true;
}

function projectChart(db: SqliteConnection["db"], data: any, capture: Capture): boolean | null {
  const { interval } = capture.query;
  if (!YAHOO_CHART_INTERVALS.some(value => value === interval)) return false;
  // Multi-day aggregates have no interval key in daily_bars. Keep them in the archive.
  if (["5d", "1wk", "1mo", "3mo"].includes(interval)) return null;
  const daily = interval === "1d";
  const { start, end } = timeWindow(capture.query);
  const result = data.chart.result[0];
  const quotes = result.indicators.quote[0];
  if (!Array.isArray(quotes.close)) return false;
  const adj = result.indicators.adjclose?.[0]?.adjclose;
  const insert = db.prepare(daily
    ? `INSERT INTO daily_bars(instrument_id,trade_date,open,high,low,close,adj_close,volume,source)
       VALUES (?,?,?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,trade_date,source) DO UPDATE SET
         open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
         adj_close=excluded.adj_close, volume=excluded.volume`
    : `INSERT INTO intraday_bars(instrument_id,ts,bar_interval,open,high,low,close,volume,source)
       VALUES (?,?,?,?,?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,bar_interval,ts) DO UPDATE SET
         open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close, volume=excluded.volume`);
  let instrumentId: number | undefined;
  for (const [i, ts] of result.timestamp.entries()) {
    if (!Number.isSafeInteger(ts) || ts < start || ts >= end) continue;
    const close = numericText(quotes.close[i]);
    if (close === null) continue;
    const iso = new Date(ts * 1000).toISOString();
    const open = numericText(quotes.open?.[i]);
    const high = numericText(quotes.high?.[i]);
    const low = numericText(quotes.low?.[i]);
    const volume = Number.isSafeInteger(quotes.volume?.[i]) && quotes.volume[i] >= 0 ? quotes.volume[i] : null;
    instrumentId ??= ensureInstrument(db, result.meta.symbol, { currency: result.meta.currency });
    if (daily) {
      insert.run(instrumentId, iso.slice(0, 10), open, high, low, close, numericText(adj?.[i]), volume);
    } else {
      insert.run(instrumentId, iso, interval, open, high, low, close, volume);
    }
  }
  if (instrumentId == null) return false;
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

function projectOptions(db: SqliteConnection["db"], data: any): boolean | null {
  const result = data.optionChain.result[0];
  if (!result.options.length) return null;
  const symbol = result.underlyingSymbol;
  const instrumentId = ensureInstrument(db, symbol);
  for (const chain of result.options) {
    const expiration = new Date(Number(chain.expirationDate) * 1000).toISOString().slice(0, 10);
    for (const [optionType, legs] of [["CALL", chain.calls], ["PUT", chain.puts]] as const) {
      for (const leg of legs) {
        if (!Number.isFinite(leg.strike) || leg.strike <= 0) throw new Error("invalid option strike");
        db.prepare(
          `INSERT INTO options
           (instrument_id,contract_symbol,expiration,option_type,strike,last_price,bid,ask,volume,open_interest,
            implied_vol,in_the_money,currency,source,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'yahoo', CURRENT_TIMESTAMP)
           ON CONFLICT(instrument_id,contract_symbol,source) DO UPDATE SET
             expiration=excluded.expiration, option_type=excluded.option_type, strike=excluded.strike,
             last_price=excluded.last_price, bid=excluded.bid, ask=excluded.ask, volume=excluded.volume,
             open_interest=excluded.open_interest, implied_vol=excluded.implied_vol,
             in_the_money=excluded.in_the_money, currency=excluded.currency, updated_at=CURRENT_TIMESTAMP`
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
          leg.currency ?? null
        );
      }
    }
  }
  return true;
}

function projectNews(db: SqliteConnection["db"], data: any, capture: Capture): boolean | null {
  if (!Array.isArray(data?.news) || !data.news.length) return null;
  const news = data.news.filter((item: any) => typeof item?.title === "string" && item.title.trim());
  if (!news.length) return false;
  const symbol = capture.scopeKey.startsWith("symbol:") ? capture.scopeKey.slice(7).toUpperCase() : null;
  const instrumentId = symbol ? ensureInstrument(db, symbol) : null;
  for (const item of news) {
    const title = item.title.trim();
    const link = typeof item?.link === "string" ? item.link : null;
    const id = String(item?.uuid ?? link ?? (symbol ?? "") + "|" + title).slice(0, 256);
    const published = Number.isFinite(item?.providerPublishTime)
      ? new Date(Number(item.providerPublishTime) * 1000).toISOString()
      : null;
    db.prepare(
      `INSERT OR REPLACE INTO news_articles(id,symbols,title,link,publisher,published_at,news_type)
       VALUES (?,?,?,?,?,?,?)`
    ).run(id, symbol, title, link, item?.publisher ?? null, published, item?.type ?? null);
    if (instrumentId != null) {
      db.prepare("INSERT OR IGNORE INTO instrument_news(instrument_id,news_id) VALUES (?,?)").run(instrumentId, id);
    }
  }
  return true;
}

// A null result means this archive item has no representation in the standard tables.
async function projectCapture(
  db: SqliteConnection["db"], runId: string, row: any, ambiguous: ReadonlySet<string>
): Promise<boolean | null> {
  if (row.error || row.http_status !== 200 || (row.task_status && row.task_status !== "complete")) return false;
  const bodyText = (await readCaptureBody(db, runId, row.id)).toString("utf8");
  const data = JSON.parse(bodyText);
  if (!data || data.error || data.finance?.error || data.chart?.error || data.quoteResponse?.error ||
      data.quoteSummary?.error || data.optionChain?.error || data.timeseries?.error) return false;
  const capture: Capture = {
    id: row.id, taskKey: row.task_key, dataset: row.dataset, scopeKey: row.scope_key, variant: row.variant,
    method: row.method, host: row.host, path: row.path, query: JSON.parse(row.query_json), body: row.request_body,
    fetchedAt: row.fetched_at, status: row.http_status, contentType: row.content_type, byteLength: row.byte_length,
    digest: row.digest, bodyText, redactedPaths: JSON.parse(row.redacted_paths_json), leaves: [],
    dynamic: Boolean(row.dynamic), error: row.error,
  };
  if (!Number.isFinite(Date.parse(capture.fetchedAt))) return false;
  if (capture.dataset !== "search" && !/^symbol:\S+$/.test(capture.scopeKey)) return false;
  // Apply the collector's identity, granularity, module and option-chain checks on replay too.
  if (["quote", "summary", "chart", "options"].includes(capture.dataset)) {
    const task = makeTask({
      dataset: capture.dataset, scopeKey: capture.scopeKey, variant: capture.variant,
      request: { method: capture.method, host: capture.host, path: capture.path, query: capture.query },
    });
    const reason = businessError(task, capture);
    if (reason) throw new Error(reason);
  }
  return withSqliteTransaction(db, () => {
    switch (capture.dataset) {
      case "quote": return projectQuote(db, data);
      case "summary": return projectSummary(db, data, capture);
      case "chart": return projectChart(db, data, capture);
      case "options": return projectOptions(db, data);
      case "search": return projectNews(db, data, capture);
      case "series":
      case "statements": return projectFinancials(db, data, capture, ambiguous);
      default: return null;
    }
  });
}

function projectionInputs(db: SqliteConnection["db"], runId: string, scopeId: string) {
  const select = `SELECT c.*, t.status AS task_status FROM yahoo_captures c
    LEFT JOIN yahoo_tasks t ON t.run_id=c.run_id AND t.task_key=c.task_key
    WHERE c.run_id=? AND c.dataset IN ('quote','summary','chart','options','search','series','statements')`;
  const direct = db.prepare(select + " AND c.id=?").get(runId, scopeId);
  if (direct) return [direct];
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
    if (version) {
      return db.prepare(select + ` AND c.scope_key IN (
        SELECT 'symbol:' || symbol FROM yahoo_members WHERE version_id=? AND market=? AND asset='EQUITY'
      ) ORDER BY c.rowid`).all(runId, version.id, market);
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

export async function project(db: SqliteConnection["db"], runId: string, scopeId: string): Promise<ProjectionResult> {
  const captures = projectionInputs(db, runId, scopeId);
  if (!captures.length) {
    return { id: scopeId, status: "failed", required: true, reasons: [`missing Yahoo input object: ${runId}/${scopeId}`] };
  }
  const ambiguous = new Set(db.prepare(
    "SELECT series_key FROM yahoo_field_mappings WHERE run_id=? AND ambiguous=1"
  ).all(runId).map(row => String(row.series_key)));
  const failures: string[] = [];
  const gaps: string[] = [];
  let projected = false;
  for (const capture of captures) {
    const label = `${capture.dataset} capture ${capture.id}`;
    if (capture.task_status === "restricted" || capture.task_status === "limited") {
      gaps.push(`${capture.task_status} ${label}`);
      continue;
    }
    try {
      const result = await projectCapture(db, runId, capture, ambiguous);
      if (result === false) failures.push(`invalid ${label}`);
      if (result === true) projected = true;
    } catch (error: any) {
      failures.push(`${label}: ${error?.message ?? error}`);
    }
  }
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
