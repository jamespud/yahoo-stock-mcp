import type { SqliteConnection } from "../storage/database.js";
import { freezeInput, type InputManifest } from "../storage/yahoo-input.js";
import { readCaptureBody } from "../storage/yahoo-objects.js";
import { parseYahooFundamentalsResponse } from "../providers/yahoo.js";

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

function projectSummary(db: SqliteConnection["db"], data: any): boolean {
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
  for (const field of fields) {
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

async function projectCapture(db: SqliteConnection["db"], runId: string, capture: any): Promise<boolean> {
  const status = Number(capture.http_status);
  if (status < 200 || status >= 300) return true;
  const body = (await readCaptureBody(db, runId, String(capture.id))).toString("utf8");
  let data: any;
  try {
    data = JSON.parse(body);
  } catch {
    return true;
  }
  if (capture.dataset === "quote") return projectQuote(db, data);
  if (capture.dataset === "summary") return projectSummary(db, data);
  if (capture.dataset === "chart") return projectChart(db, data, capture);
  if (capture.dataset === "series" || capture.dataset === "statements") return projectFinancials(db, data, capture);
  return true;
}

export async function project(db: SqliteConnection["db"], runId: string, scopeId: string): Promise<ProjectionResult> {
  const direct = db.prepare("SELECT * FROM yahoo_captures WHERE run_id = ? AND id = ?").get(runId, scopeId);
  const captures = direct
    ? [direct]
    : db.prepare("SELECT * FROM yahoo_captures WHERE run_id = ? AND scope_key = ? ORDER BY rowid").all(runId, scopeId);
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
