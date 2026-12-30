import { assertProviderIdentity } from "../storage/provider-identity.js";
import { decimalDifference } from "../storage/values.js";
import { assessInvestingFinancials } from "../providers/investing-quality.js";
import {
  checkDailyQuote,
  fetchInvestingDaily,
  investingWindow,
  parseInvestingDaily,
} from "../providers/investing-daily.js";
import { z } from "zod";
import { isValidIsoDate } from "../validation.js";
import type { SqliteConnection } from "../storage/database.js";
import { sqliteDatabase, withSqliteTransaction } from "../storage/sqlite.js";
import { archiveSnapshot, investingSeries, latestDailySnapshotId, registerSnapshotChecks } from "../storage/provider-snapshots.js";
import {
  calendars,
  calendarRowsInWindow,
  yahooCalendarDocument,
  yahooSupplement,
} from "../providers/yahoo-supplements.js";
import { fetchInvestingQuote, type InvestingEvidence, type InvestingSnapshot } from "../providers/investing.js";
import { readCaptureBody } from "../storage/yahoo-objects.js";
import { statementVersions, statementWinner } from "./yahoo-quality.js";
import { replayInvestingSnapshot, syncInvesting } from "./sync.service.js";

const symbol = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9^][A-Z0-9.^=_-]{0,39}$/);
const dataset = z.enum([
  "daily",
  "snapshot",
  "quote",
  "economic_event",
  "ipo_info",
  "splits",
  "ratings",
  "news",
  "pressrelease",
  "all",
]);
const date = z.string().refine(isValidIsoDate);
const offset = z.number().int().min(0).max(1000000);
const id = z.number().int().positive();
const page = { offset: offset.default(0), limit: z.number().int().min(1).max(200).default(50) };
export const syncInput = z.strictObject({
  dataset,
  symbol: symbol.optional(),
  from: date.optional(),
  to: date.optional(),
  offset: offset.optional(),
  replaySnapshotId: id.optional(),
  page: z
    .strictObject({
      url: z
        .string()
        .max(512)
        .regex(/^https:\/\/www\.investing\.com\/(equities|etfs)\/[a-z0-9-]+-historical-data$/),
      text: z.string().min(1).max(1000000),
    })
    .optional(),
  cursor: z.string().min(1).max(4096).optional(),
});
export const readInput = z.strictObject({
  dataset,
  symbol: symbol.optional(),
  snapshotId: id.optional(),
  ...page,
  offset: z.number().int().nonnegative().default(0),
  view: z
    .enum([
      "history",
      "prices",
      "series",
      "data",
      "raw",
      "financials",
      "ratios",
      "dividends",
      "profile",
      "earnings",
      "forecast",
      "holders",
      "epsForecastHistory",
      "institutionalHoldings",
      "quote",
    ])
    .default("data"),
});

function providerFor(dataset: string) {
  return dataset === "daily" || dataset === "snapshot" || dataset === "quote" ? "investing" : "yahoo";
}

function scopeOf(input: { dataset: string; symbol?: string }) {
  if (Object.hasOwn(calendars, input.dataset)) {
    if (input.symbol) throw Error("Market calendars do not accept a symbol");
    return "GLOBAL";
  }
  if (!input.symbol) throw Error("symbol required");
  return input.symbol;
}

export async function syncProvider(args: unknown) {
  const input = syncInput.parse(args);
  const scope = scopeOf(input);
  if (input.replaySnapshotId != null) {
    if (
      input.dataset !== "snapshot" ||
      input.page ||
      input.from ||
      input.to ||
      input.cursor ||
      input.offset != null
    )
      throw Error("replaySnapshotId requires snapshot and symbol only");
    return replayInvestingSnapshot(scope, input.replaySnapshotId);
  }
  if (input.page && input.dataset !== "daily") throw Error("Only daily accepts page");
  const window = input.dataset === "daily" && !input.page ? investingWindow(input.from, input.to) : undefined;
  const market = Object.hasOwn(calendars, input.dataset);
  if (market) {
    if (!input.from || !input.to || input.from >= input.to) throw Error("Expected from < to (exclusive)");
  } else if (!window && (input.from || input.to))
    throw Error("Date ranges require a market calendar or direct daily request");
  const feed = ["news", "pressrelease", "all"].includes(input.dataset);
  if ((input.cursor && !feed) || (input.offset != null && (feed || providerFor(input.dataset) === "investing")))
    throw Error("Unexpected pagination option for " + input.dataset);
  if (input.dataset === "snapshot") return syncInvesting(scope, { register: true });
  const db = await sqliteDatabase();
  if (input.dataset === "quote" || input.dataset === "daily") {
    const lookup = db.prepare("SELECT yahoo_symbol,investing_id FROM instruments WHERE symbol=?");
    const ticker = (lookup.get(scope)?.yahoo_symbol || scope).toUpperCase();
    assertProviderIdentity(db, scope, ticker);
    const pageDaily = input.page && parseInvestingDaily(input.page.text, ticker);
    const evidence: InvestingEvidence = { queries: [], responses: [] };
    const quote = await fetchInvestingQuote(ticker, evidence);
    if (typeof quote.identity.exchange !== "string" || !quote.identity.exchange.trim())
      throw Error("Missing Investing exchange for " + ticker);
    const verifyIdentity = () =>
      assertProviderIdentity(db, scope, ticker, quote.identity.investingId, quote.identity.exchange);
    if (window) verifyIdentity();
    const direct = window && (await fetchInvestingDaily(quote.identity.investingId, window));
    return withSqliteTransaction(db, () => {
      verifyIdentity();
      const daily = direct?.daily ?? pageDaily;
      if (daily) {
        const url = direct?.url ?? input.page!.url;
        const { bars, ...range } = daily;
        const quoteCheck = checkDailyQuote(bars, quote);
        const quarantined = quoteCheck === "different" || quoteCheck === "unconfirmed";
        const summary = {
          source: direct ? "investing_rest" : "client_page",
          url,
          identity: quote.identity,
          ...range,
          quoteCheck,
          quarantined,
          latestPriceAt: quote.latestPriceAt,
          latestPrice: quote.latestPrice,
          count: bars.length,
        };
        const snapshotId = archiveSnapshot(
          db,
          "investing",
          "daily",
          scope,
          { symbol: ticker, url: direct?.requestUrl ?? url, queries: evidence.queries },
          JSON.stringify({ text: direct?.raw ?? input.page!.text, graphql: evidence.responses }),
          { ...summary, bars },
        );
        return {
          status: quarantined ? "partial" : "success",
          snapshotId,
          scope,
          dataset: input.dataset,
          ...summary,
        };
      }
      const snapshotId = archiveSnapshot(
        db,
        "investing",
        "quote",
        scope,
        { symbol: ticker, queries: evidence.queries },
        "[" + evidence.responses.join(",") + "]",
        quote,
      );
      return { status: "success", snapshotId, scope, dataset: input.dataset, ...quote };
    });
  }
  const { raw, rows, ...pagination } = await yahooSupplement({ ...input, dataset: input.dataset });
  const snapshotId = archiveSnapshot(db, "yahoo", input.dataset, scope, input, raw, rows);
  return {
    status: rows.length ? "success" : "empty",
    snapshotId,
    scope,
    dataset: input.dataset,
    count: rows.length,
    ...pagination,
  };
}

function getSnapshot(db: SqliteConnection["db"], dataset: string, scope: string, snapshotId?: number) {
  const record = db
    .prepare(
      `SELECT * FROM provider_snapshots WHERE provider=? AND dataset=? AND scope=?
    AND (? IS NULL OR id=?) ORDER BY observed_at DESC,id DESC LIMIT 1`,
    )
    .get(providerFor(dataset), dataset, scope, snapshotId ?? null, snapshotId ?? null);
  return record as
    | {
        id: number;
        observed_at: number;
        provider: string;
        request_json: string;
        response_json: string;
        normalized_json: string;
      }
    | undefined;
}

// A deleted owner leaves a tombstone. Raw/history remain accessible for audit.
function assertSnapshotOwner(db: SqliteConnection["db"], scope: string, snapshotId: number) {
  const binding = db.prepare(`SELECT b.instrument_id, i.id AS current_id
    FROM provider_snapshot_bindings b LEFT JOIN instruments i ON i.symbol=?
    WHERE b.snapshot_id=?`).get(scope, snapshotId);
  if (binding && (binding.instrument_id == null || binding.instrument_id !== binding.current_id))
    throw Error("Investing snapshot no longer bound to this instrument: " + scope);
}

function slice<T>(rows: T[], start: number, limit: number) {
  return {
    total: rows.length,
    rows: rows.slice(start, start + limit),
    nextOffset: start + limit < rows.length ? start + limit : null,
  };
}

export async function readProvider(args: unknown) {
  const input = readInput.parse(args);
  const scope = scopeOf(input);
  const { view, offset, limit, snapshotId, dataset } = input;
  const db = await sqliteDatabase();
  if (view !== "raw" && offset > 1000000) throw Error("Row offset exceeds 1000000");
  if (view === "history") {
    if (snapshotId) throw Error("History lists all versions. Omit snapshotId");
    const rows = db
      .prepare(
        `SELECT id,observed_at,provider FROM provider_snapshots WHERE provider=? AND dataset=? AND scope=?
      ORDER BY observed_at DESC,id DESC LIMIT ? OFFSET ?`,
      )
      .all(providerFor(dataset), dataset, scope, limit + 1, offset);
    return { scope, dataset, rows: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
  }
  const anchor = view === "series" && dataset === "daily" && snapshotId == null
    ? latestDailySnapshotId(db, scope)
    : snapshotId;
  const record = getSnapshot(db, dataset, scope, anchor);
  if (!record) throw Error("No matching provider snapshot");
  const meta = {
    snapshotId: record.id,
    observedAt: record.observed_at,
    scope,
    dataset,
    provider: record.provider,
    pointInTimeSafe: false,
  };
  if (view === "raw") {
    const source = record.response_json as string;
    const end = offset + limit * 512;
    return {
      ...meta,
      request: JSON.parse(record.request_json),
      text: source.slice(offset, end),
      nextOffset: end < source.length ? end : null,
    };
  }
  const data = JSON.parse(record.normalized_json);
  if (record.provider === "investing") {
    const request = JSON.parse(record.request_json);
    assertProviderIdentity(db, scope, request.symbol, data.identity.investingId, data.identity.exchange);
    if (dataset === "snapshot") {
      assertSnapshotOwner(db, scope, record.id);
      if (request.currencyPolicy !== "reported-only")
        for (const item of data.financials) item.currency = "UNKNOWN";
      for (const item of data.earnings) if (item.periodType === "ANNUAL") item.reportMonth = null;
    }
  }
  if (view === "series") {
    if (dataset !== "daily") throw Error("series requires dataset daily");
    const versions = investingSeries(db, scope, record.id, data.identity.investingId, data.url, limit + 1, offset);
    return {
      ...meta,
      source: data.source,
      url: data.url,
      identity: data.identity,
      rows: versions.slice(0, limit),
      nextOffset: versions.length > limit ? offset + limit : null,
    };
  }
  if (dataset === "daily") {
    if (view !== "data") throw Error("Use data, raw or history for Investing daily bars");
    const { bars, ...summary } = data;
    return { ...meta, ...summary, ...slice(bars, offset, limit) };
  }
  if (dataset === "quote") {
    if (view === "data" || view === "quote") return { ...meta, ...data };
    if (view !== "prices") throw Error("Use data, quote, prices, raw or history for Investing quotes");
    registerSnapshotChecks(db);
    // Preserve every capture, but expose only the last revision per source timestamp at the requested cutoff.
    const rows = db
      .prepare(
        `WITH versions AS (
      SELECT id AS snapshotId, observed_at AS observedAt,
        json_extract(normalized_json,'$.latestPriceAt') AS latestPriceAt,
        json_extract(normalized_json,'$.latestPrice') AS latestPrice,
        row_number() OVER (PARTITION BY json_extract(normalized_json,'$.latestPriceAt') ORDER BY id DESC) AS revision
      FROM provider_snapshots WHERE provider='investing' AND dataset='quote' AND scope=? AND id<=?
        AND json_extract(normalized_json,'$.identity.investingId')=?
        AND provider_venue(json_extract(normalized_json,'$.identity.exchange'))=provider_venue(?)
    ) SELECT snapshotId, observedAt, latestPriceAt, latestPrice FROM versions WHERE revision=1
      ORDER BY latestPriceAt DESC LIMIT ? OFFSET ?`,
      )
      .all(scope, record.id, data.identity.investingId, data.identity.exchange, limit + 1, offset);
    return {
      ...meta,
      identity: data.identity,
      rows: rows.slice(0, limit),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }
  if (view === "prices") throw Error("prices requires dataset quote");
  if (dataset !== "snapshot") {
    if (view !== "data") throw Error("Use data, raw or history for Yahoo supplements");
    const request = JSON.parse(record.request_json);
    const rows = Object.hasOwn(calendars, dataset) ? calendarRowsInWindow(data, request.from, request.to) : data;
    return { ...meta, request, ...slice(rows, offset, limit) };
  }
  if (view === "financials") {
    const fields = assessInvestingFinancials(data.financials).map(({ field, flags }) => ({ ...field, flags }));
    return { ...meta, identity: data.identity, ...slice(fields, offset, limit) };
  }
  const { identity, latestPrice, high52Week, low52Week, dividendSummary } = data as InvestingSnapshot;
  if (view === "data" || view === "quote")
    return {
      ...meta,
      identity,
      latestPrice,
      latestPriceAt: data.latestPriceAt ?? null,
      high52Week,
      low52Week,
      dividendSummary,
    };
  return {
    ...meta,
    identity,
    ...(Array.isArray(data[view]) ? slice(data[view], offset, limit) : { value: data[view] }),
  };
}

// Only pair explicitly mapped concepts. Display labels, EPS definitions and
// Yahoo supplemental revenue are not interchangeable.
const metrics = {
  revenue: ["INCOME", "Total Revenue", "total_revenues_standard"],
  grossProfit: ["INCOME", "Gross Profit", "gross_profit"],
  operatingIncome: ["INCOME", "Operating Income", "operating_income"],
  netIncome: ["INCOME", "Net Income", "net_income"],
  assets: ["BALANCE", "Total Assets", "total_assets"],
  operatingCashFlow: ["CASHFLOW", "Operating Cash Flow", "cash_from_operations"],
  capex: ["CASHFLOW", "Capital Expenditure", "capital_expenditure"],
} as const;
export const compareInput = z.strictObject({
  symbol,
  metric: z.enum(Object.keys(metrics) as [keyof typeof metrics, ...(keyof typeof metrics)[]]),
  yahooRunId: z.string().min(1).optional(),
  alignment: z.enum(["exact", "monthEnd"]).default("exact"),
  period: z.enum(["ANNUAL", "QUARTERLY"]),
  snapshotId: id.optional(),
  prefer: z.enum(["yahoo", "investing"]).default("yahoo"),
  ...page,
});

export async function compareProviders(args: unknown) {
  const { symbol, metric, period, snapshotId, yahooRunId, prefer, offset, limit, alignment } =
    compareInput.parse(args);
  const db = await sqliteDatabase();
  const [statement, field, key] = metrics[metric];
  const instrument = db.prepare("SELECT yahoo_symbol,investing_id FROM instruments WHERE symbol=?").get(symbol);
  if (!instrument) throw Error("Unknown instrument");
  const ticker = (instrument.yahoo_symbol || symbol).toUpperCase();
  const record = getSnapshot(db, "snapshot", symbol, snapshotId);
  if (!record && snapshotId) throw Error("No matching provider snapshot");
  if (record) assertSnapshotOwner(db, symbol, record.id);
  const snapshot = record ? (JSON.parse(record.normalized_json) as InvestingSnapshot) : null;
  const request = record && JSON.parse(record.request_json);
  assertProviderIdentity(db, symbol, ticker, snapshot?.identity.investingId, snapshot?.identity.exchange);
  if (
    snapshot &&
    (request.symbol.toUpperCase() !== ticker || snapshot.identity.investingId !== instrument.investing_id)
  )
    throw Error("Provider identities changed");
  const fields = snapshot?.financials ?? [];
  if (request?.currencyPolicy !== "reported-only") for (const item of fields) item.currency = "UNKNOWN";
  const investing = new Map(
    assessInvestingFinancials(fields)
      .filter(({ field: r }) => r.statementType === statement && r.periodType === period && r.providerKey === key)
      .map((row) => [row.field.periodEnd, row]),
  );
  const prefix = [ticker, statement, period, ""].join("|");
  const keys = db
    .prepare(
      `SELECT DISTINCT entity_key FROM yahoo_versions WHERE is_projection=1 AND entity_key BETWEEN ? AND ?
    AND (? IS NULL OR run_id=?)`,
    )
    .all(prefix, prefix + "\u{10ffff}", yahooRunId ?? null, yahooRunId ?? null);
  if (yahooRunId && !keys.length) throw Error("No matching Yahoo projections in this run");
  const dates = new Set<string>();
  for (const row of keys) {
    const parts = row.entity_key.split("|");
    if (parts[4] === field) dates.add(parts[3]);
  }
  const winners = new Map(
    [...dates].map((date) => {
      const versions = statementVersions(db, prefix + date + "|" + field).filter(
        (v) => !yahooRunId || v.source?.runId === yahooRunId,
      );
      return [date, statementWinner(versions)];
    }),
  );
  const trustedDates = [...dates].filter((date) => isValidIsoDate(date) && winners.get(date)?.value != null);
  // Only allow a unique month-end pair within one week. Never slide across months.
  const paired = new Map<string, string>();
  if (alignment === "monthEnd") {
    for (const end of trustedDates) {
      const month = end.slice(0, 7);
      if (investing.has(end) || new Date(Date.parse(end) + 86400000).getUTCDate() !== 1) continue;
      const candidates = [...investing.keys()].filter((d) => isValidIsoDate(d) && d.startsWith(month));
      if (
        candidates.length === 1 &&
        trustedDates.filter((d) => d.startsWith(month)).length === 1 &&
        Math.abs(Date.parse(candidates[0]) - Date.parse(end)) <= 7 * 86400000
      )
        paired.set(end, candidates[0]);
    }
  }
  const matched = new Set(paired.values());
  for (const end of investing.keys()) if (!matched.has(end)) dates.add(end);
  const rows = [...dates]
    .sort()
    .reverse()
    .map((periodEnd) => {
      const winner = winners.get(periodEnd);
      const yahoo = winner
        ? {
            provider: "yahoo",
            versionId: winner.id,
            source: winner.source,
            value: winner.value,
            currency: winner.currency,
            basis: winner.basis,
            observedAt: winner.observedAt,
          }
        : null;
      const candidate = matched.has(periodEnd) ? undefined : investing.get(paired.get(periodEnd) ?? periodEnd);
      const other = candidate ? { ...candidate.field, provider: "investing", flags: candidate.flags } : null;
      const comparable =
        other &&
        !other.flags.length &&
        other.value != null &&
        yahoo?.value != null &&
        yahoo.currency === other.currency;
      const difference = comparable ? decimalDifference(other.valueText ?? String(other.value), yahoo.value!) : null;
      const status =
        other?.flags.includes("conflict") || other?.flags.includes("invalid")
          ? "untrustedInvesting"
          : !yahoo && winners.has(periodEnd)
            ? "untrustedYahoo"
            : !other
              ? "yahooOnly"
              : other.flags.length || (yahoo && !comparable)
                ? "incompatible"
                : !yahoo
                  ? "investingOnly"
                  : difference === "0"
                    ? "equal"
                    : "different";
      const eligible = other && !other.flags.length ? other : null;
      return {
        periodEnd,
        aligned: paired.has(periodEnd),
        status,
        yahoo,
        investing: other,
        difference,
        selected:
          status === "incompatible" ? null : prefer === "yahoo" ? (yahoo ?? eligible) : (eligible ?? yahoo),
      };
    });
  return {
    symbol,
    metric,
    period,
    prefer,
    alignment,
    investingCurrencyBasis: "reported currency only, otherwise UNKNOWN",
    pointInTimeSafe: false,
    yahooRunId,
    snapshotId: record?.id ?? null,
    investingObservedAt: record?.observed_at ?? null,
    ...slice(rows, offset, limit),
  };
}

const summaryPaths = {
  filings: ["secFilings", "filings"],
  officers: ["assetProfile", "companyOfficers"],
  insiders: ["insiderHolders", "holders"],
  gaap: ["earningsHistoryGaap", "history"],
  nonGaap: ["earningsHistoryNonGaap", "history"],
  gaapTrend: ["earningsTrendGaap", "trend"],
  nonGaapTrend: ["earningsTrendNonGaap", "trend"],
  holdings: ["topHoldings", "holdings"],
  weights: ["topHoldings", "sectorWeightings"],
  actions: ["corporateActions", "corporateActions"],
  indexTrend: ["indexTrend", "estimates"],
  brokerages: ["fundProfile", "brokerages"],
};
export const detailInput = z.strictObject({
  runId: z.string().min(1),
  symbol,
  view: z.enum(["earnings", "sp_earnings", ...Object.keys(summaryPaths)]),
  ...page,
});

// Read the existing Yahoo object store directly. Keep the two calendars
// separate and identify the source capture of every returned row.
export async function yahooDetails(args: unknown) {
  const { runId, symbol, view, offset, limit } = detailInput.parse(args);
  const db = await sqliteDatabase();
  const calendar = view === "earnings" || view === "sp_earnings";
  const ids = db
    .prepare(
      `SELECT c.id,c.variant FROM yahoo_captures c JOIN yahoo_tasks t
    ON c.run_id=t.run_id AND c.task_key=t.task_key
    WHERE c.run_id=? AND c.scope_key=? AND c.dataset=? AND c.http_status=200
    AND c.error IS NULL AND t.status='complete'
    ORDER BY c.rowid`,
    )
    .all(runId, "symbol:" + symbol, calendar ? "calendar" : "summary");
  const rows: { captureId: string; value: unknown }[] = [];
  let latestActual: string | null = null;
  let present = false;
  for (const { id, variant } of ids) {
    if (calendar && !variant.startsWith(view + ":")) continue;
    const data = JSON.parse((await readCaptureBody(db, runId, id)).toString("utf8"));
    if (calendar) {
      const doc = yahooCalendarDocument(data);
      if (!Array.isArray(doc?.rows) || !Array.isArray(doc.columns)) continue;
      present = true;
      for (const row of doc.rows) {
        const value = Object.fromEntries(doc.columns.map((c: any, i: number) => [c.id, row[i]]));
        if (value.ticker !== symbol) throw Error("Unexpected calendar symbol");
        const date = String(value.startdatetime).slice(0, 10);
        if (value.epsactual != null && isValidIsoDate(date) && (!latestActual || date > latestActual))
          latestActual = date;
        rows.push({ captureId: id, value });
      }
    } else {
      const [module, key] = summaryPaths[view as keyof typeof summaryPaths];
      const values = data.quoteSummary?.result?.[0]?.[module]?.[key];
      if (!Array.isArray(values)) continue;
      present = true;
      for (const value of values) rows.push({ captureId: id, value });
    }
  }
  return { runId, symbol, view, present, ...(calendar ? { latestActual } : {}), ...slice(rows, offset, limit) };
}
