import type { SqliteConnection } from "../storage/database.js";
import { withSqliteTransaction } from "../storage/sqlite.js";
import { freezeInput, type InputManifest } from "../storage/yahoo-input.js";
import { readCaptureBody } from "../storage/yahoo-objects.js";
import { readVersions, recordVersion } from "./yahoo-quality.js";
import {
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

function projectSummary(db: SqliteConnection["db"], data: any, capture: any): boolean {
  const result = data?.quoteSummary?.result?.[0];
  const symbol = result?.price?.symbol ?? result?.quoteType?.symbol;
  if (typeof symbol !== "string" || !symbol.trim()) return false;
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
  const asOf = String(capture.fetched_at ?? new Date().toISOString()).slice(0, 10);
  for (const ratio of extractRatiosFromSummary(result, symbol, asOf)) {
    if (ratio.value == null || !Number.isFinite(ratio.value)) continue;
    db.prepare(
      `INSERT INTO ratios(instrument_id,metric,as_of,value,source) VALUES (?,?,?,?,?)
       ON CONFLICT(instrument_id,metric,as_of) DO UPDATE SET value=excluded.value, source=excluded.source`
    ).run(id, ratio.metric, ratio.asOf, String(ratio.value), ratio.source);
  }
  for (const dividend of extractDividendsFromSummary(result)) {
    db.prepare(
      `INSERT INTO dividends(instrument_id,ex_date,amount,pay_date,ttm_dividend,yield_pct,source)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(instrument_id,ex_date) DO UPDATE SET amount=excluded.amount, pay_date=excluded.pay_date,
         ttm_dividend=excluded.ttm_dividend, yield_pct=excluded.yield_pct, source=excluded.source`
    ).run(
      id,
      dividend.exDate,
      String(dividend.amount),
      dividend.payDate,
      dividend.ttmDividend == null ? null : String(dividend.ttmDividend),
      dividend.yieldPct == null ? null : String(dividend.yieldPct),
      dividend.source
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
      String(capture.fetched_at ?? new Date().toISOString()).slice(0, 19).replace("T", " "),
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
  for (const event of extractCalendarEvents(result)) {
    db.prepare(
      `INSERT INTO company_events(instrument_id,event_type,event_date,details,source)
       VALUES (?,?,?,?, 'yahoo')
       ON CONFLICT(instrument_id,event_type) DO UPDATE SET event_date=excluded.event_date, details=excluded.details, source=excluded.source`
    ).run(id, event.eventType, event.eventDate, event.details ?? null);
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

function projectFinancials(db: SqliteConnection["db"], data: any, capture: any): boolean {
  if (Number(capture.http_status) < 200 || Number(capture.http_status) >= 300) return true;
  const query = JSON.parse(String(capture.query_json ?? "{}"));
  const types = String(query.type ?? "").split(",").filter(Boolean);
  if (!types.length) return false;
  let symbol = String(capture.scope_key ?? "").startsWith("symbol:")
    ? String(capture.scope_key).slice(7).toUpperCase()
    : String(data?.timeseries?.result?.[0]?.meta?.symbol?.[0] ?? "").toUpperCase();
  if (!symbol) return false;
  let fields;
  try {
    fields = parseYahooFundamentalsResponse(data, types, Number(query.period2) || Math.floor(Date.now() / 1000));
  } catch {
    return true;
  }
  if (!fields.length) return true;
  const instrumentId = ensureInstrument(db, symbol);
  const stmt = db.prepare(
    `INSERT INTO financial_statements
     (instrument_id,statement_type,period_type,period_end,field_name,value,currency,source,value_basis)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(instrument_id,statement_type,period_type,period_end,field_name) DO UPDATE SET
       value = COALESCE(excluded.value, financial_statements.value),
       currency = excluded.currency, source = excluded.source, value_basis = excluded.value_basis`
  );
  const observedAt = Date.parse(String(capture.fetched_at ?? new Date().toISOString()));
  for (const field of fields) {
    const valueText = field.value == null ? null : String(field.value);
    const entityKey = [symbol, field.statementType, field.periodType, field.periodEnd, field.fieldName, field.valueBasis ?? "unknown", field.currency].join("|");
    const existing = readVersions(db, entityKey);
    const sameTime = existing.some((version) => version.observedAt === observedAt && version.value !== valueText);
    recordVersion(db, {
      entityKey,
      observedAt,
      availableAt: Number.isFinite(observedAt) ? observedAt : null,
      revision: String(capture.digest ?? capture.id ?? ""),
      value: valueText,
      flags: field.valueBasis === "unknown" ? ["unverified"] : [],
    });
    if (sameTime) continue;
    stmt.run(
      instrumentId,
      field.statementType,
      field.periodType,
      field.periodEnd,
      field.fieldName,
      field.value == null ? null : String(field.value),
      field.currency,
      "yahoo",
      field.valueBasis ?? "unknown"
    );
  }
  return true;
}

function projectChart(db: SqliteConnection["db"], data: any, capture: any): boolean {
  const result = data?.chart?.result?.[0];
  const symbol = result?.meta?.symbol ?? (String(capture.scope_key ?? "").startsWith("symbol:")
    ? String(capture.scope_key).slice(7)
    : "");
  const timestamps = result?.timestamp;
  const quotes = result?.indicators?.quote?.[0];
  if (typeof symbol !== "string" || !symbol.trim() || !Array.isArray(timestamps) || !quotes) return false;
  const instrumentId = ensureInstrument(db, symbol, { currency: result?.meta?.currency });
  const query = JSON.parse(String(capture.query_json ?? "{}"));
  const interval = String(query.interval ?? String(capture.variant ?? "").split(":")[0] ?? "1d");
  const daily = ["1d", "5d", "1wk", "1mo", "3mo"].includes(interval);
  const adj = result?.indicators?.adjclose?.[0]?.adjclose;
  let latestDate: string | null = null;
  for (let i = 0; i < timestamps.length; i++) {
    const ts = Number(timestamps[i]);
    if (!Number.isFinite(ts)) continue;
    const iso = new Date(ts * 1000).toISOString();
    const close = numericText(quotes.close?.[i]);
    if (!close) continue;
    const open = numericText(quotes.open?.[i]) ?? close;
    const high = numericText(quotes.high?.[i]) ?? close;
    const low = numericText(quotes.low?.[i]) ?? close;
    const volume = Number.isFinite(quotes.volume?.[i]) ? Math.trunc(Number(quotes.volume[i])) : null;
    if (daily) {
      const tradeDate = iso.slice(0, 10);
      if (!latestDate || tradeDate > latestDate) latestDate = tradeDate;
      db.prepare(
        `INSERT INTO daily_bars(instrument_id,trade_date,open,high,low,close,adj_close,volume,source)
         VALUES (?,?,?,?,?,?,?,?, 'yahoo')
         ON CONFLICT(instrument_id,trade_date,source) DO UPDATE SET
           open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
           adj_close=excluded.adj_close, volume=excluded.volume`
      ).run(instrumentId, iso.slice(0, 10), open, high, low, close, numericText(adj?.[i]), volume);
    } else {
      db.prepare(
        `INSERT INTO intraday_bars(instrument_id,ts,bar_interval,open,high,low,close,volume,source)
         VALUES (?,?,?,?,?,?,?,?, 'yahoo')
         ON CONFLICT(instrument_id,bar_interval,ts) DO UPDATE SET
           open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close, volume=excluded.volume`
      ).run(instrumentId, iso, interval, open, high, low, close, volume);
    }
  }
  if (latestDate) {
    db.prepare(
      `INSERT INTO sync_state(instrument_id,last_bar_date,updated_at)
       VALUES (?,?,CURRENT_TIMESTAMP)
       ON CONFLICT(instrument_id) DO UPDATE SET last_bar_date=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP`
    ).run(instrumentId, latestDate);
  }
  return true;
}

function projectOptions(db: SqliteConnection["db"], data: any, capture: any): boolean {
  const result = data?.optionChain?.result?.[0];
  const symbol = result?.underlyingSymbol ?? (String(capture.scope_key ?? "").startsWith("symbol:") ? String(capture.scope_key).slice(7) : "");
  if (!result || typeof symbol !== "string" || !symbol.trim()) return false;
  const instrumentId = ensureInstrument(db, symbol);
  let count = 0;
  for (const chain of result.options ?? []) {
    if (!Number.isFinite(chain?.expirationDate)) continue;
    const expiration = new Date(Number(chain.expirationDate) * 1000).toISOString().slice(0, 10);
    for (const [optionType, legs] of [["CALL", chain.calls], ["PUT", chain.puts]] as const) {
      for (const leg of Array.isArray(legs) ? legs : []) {
        if (!leg?.contractSymbol || !Number.isFinite(leg.strike)) continue;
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
        count++;
      }
    }
  }
  return count > 0 || result.options?.length === 0;
}

function projectNews(db: SqliteConnection["db"], data: any, capture: any): boolean {
  const news = Array.isArray(data?.news) ? data.news : [];
  if (!news.length) return true;
  const symbol = String(capture.scope_key ?? "").startsWith("symbol:")
    ? String(capture.scope_key).slice(7).toUpperCase()
    : null;
  const instrumentId = symbol ? ensureInstrument(db, symbol) : null;
  for (const item of news) {
    const title = typeof item?.title === "string" ? item.title : "";
    if (!title) continue;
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

async function projectCapture(db: SqliteConnection["db"], runId: string, capture: any): Promise<boolean> {
  const status = Number(capture.http_status);
  if (status < 200 || status >= 300) return true;
  if (["discovery-page", "discovery-asset", "stream"].includes(String(capture.dataset))) return true;
  const body = (await readCaptureBody(db, runId, String(capture.id))).toString("utf8");
  if (!body.length && Number(capture.byte_length ?? 0) === 0) return true;
  let data: any;
  try {
    data = JSON.parse(body);
  } catch {
    return false;
  }
  return withSqliteTransaction(db, () => {
    if (capture.dataset === "quote") return projectQuote(db, data);
    if (capture.dataset === "summary") return projectSummary(db, data, capture);
    if (capture.dataset === "chart") return projectChart(db, data, capture);
    if (capture.dataset === "options") return projectOptions(db, data, capture);
    if (capture.dataset === "search") return projectNews(db, data, capture);
    if (capture.dataset === "series" || capture.dataset === "statements") return projectFinancials(db, data, capture);
    return true;
  });
}

export async function project(db: SqliteConnection["db"], runId: string, scopeId: string): Promise<ProjectionResult> {
  const direct = db.prepare("SELECT * FROM yahoo_captures WHERE run_id = ? AND id = ?").get(runId, scopeId);
  const scoped = direct
    ? [direct]
    : db.prepare("SELECT * FROM yahoo_captures WHERE run_id = ? AND scope_key = ? ORDER BY rowid").all(runId, scopeId);
  const captures = scoped.length
    ? scoped
    : db.prepare("SELECT * FROM yahoo_captures WHERE run_id = ? ORDER BY rowid").all(runId);
  if (!captures.length) {
    return { id: scopeId, status: "failed", required: true, reasons: [`missing Yahoo input object: ${runId}/${scopeId}`] };
  }
  const failures: string[] = [];
  for (const capture of captures) {
    try {
      if (!(await projectCapture(db, runId, capture))) failures.push(`invalid ${capture.dataset} capture ${capture.id}`);
    } catch (error: any) {
      failures.push(String(error?.message ?? error));
    }
  }
  return failures.length
    ? { id: scopeId, status: "failed", required: true, reasons: failures }
    : { id: scopeId, status: "complete", required: true, reasons: [] };
}

export { freezeInput } from "../storage/yahoo-input.js";

export function freezeInputs(db: SqliteConnection["db"], runIds: string[]): InputManifest {
  return freezeInput(db, runIds);
}
