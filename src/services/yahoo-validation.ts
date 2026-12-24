import { parseYahooFundamentalsResponse, requireYahooRevenue } from "../providers/yahoo.js";
import { makeTask, type YahooTask, type Capture } from "../providers/yahoo-contracts.js";
import { YAHOO_EXTRA_PROBE_KEYS } from "../providers/yahoo-financial-catalog.js";
import { sqliteDatabase } from "../storage/sqlite.js";

const extra = new Set<string>(YAHOO_EXTRA_PROBE_KEYS);
const revenueKeys = ["EQ2CG_12M", "annualTotalRevenue", "EQ2CG_3M", "quarterlyTotalRevenue"];

function observations(results: any[], key: string): boolean {
  return results.some(
    (r) =>
      Array.isArray(r?.meta?.type) &&
      r.meta.type.includes(key) &&
      Array.isArray(r?.[key]) &&
      r[key].some(
        (item: any) =>
          /^\d{4}-\d\d-\d\d$/.test(item?.asOfDate) &&
          [item.restatedValue?.raw, item.reportedValue?.raw].some(Number.isFinite),
      ),
  );
}

function validIdentity(row: any, task: YahooTask) {
  const ids = row?.meta?.symbol;
  return (
    Array.isArray(ids) &&
    ids.some((id: unknown) => typeof id === "string" && id.toUpperCase() === task.scopeKey.slice(7).toUpperCase())
  );
}

export function financialPage(task: YahooTask, capture: Capture) {
  const requested = String(task.request.query?.type ?? "")
    .split(",")
    .filter(Boolean);
  const parsed = capture.status === 200 ? parse(capture)?.timeseries?.result : [];
  const results: any[] = Array.isArray(parsed) ? parsed.filter((r) => validIdentity(r, task)) : [];
  const returned = new Set(results.flatMap((r) => (Array.isArray(r?.meta?.type) ? r.meta.type : [])));
  const missing = requested.filter((key) => !returned.has(key));
  const valued = requested.filter((key) => observations(results, key));
  // Mixed valid/unsupported batches may silently omit individual keys with HTTP 200.
  const children =
    requested.length > 1
      ? missing.map((key) =>
          makeTask({
            dataset: "statements",
            scopeKey: task.scopeKey,
            variant: `single:${key}`,
            parentKey: task.taskKey,
            request: { ...task.request, query: { ...task.request.query, type: key } },
          }),
        )
      : [];
  const missingCore = requested.length === 1 && missing.some((k) => !extra.has(k));
  return { children, missingCore, empty: !valued.length, missing };
}

export async function revenueGap(runId: string, task: YahooTask, capture: Capture, hasChildren: boolean) {
  if (hasChildren) return null;
  const db = await sqliteDatabase();
  const pending = db
    .prepare(
      `SELECT 1 FROM yahoo_tasks WHERE run_id=? AND dataset='statements'
    AND scope_key=? AND status='pending' AND task_key<>? LIMIT 1`,
    )
    .get(runId, task.scopeKey, task.taskKey);
  if (pending) return null;
  const quote = db
    .prepare(
      "SELECT body_text FROM yahoo_captures WHERE run_id=? AND dataset='quote' AND scope_key=? AND http_status=200",
    )
    .get(runId, task.scopeKey);
  const symbol = task.scopeKey.slice(7).toUpperCase();
  const quoteType = quote && readJson(String(quote.body_text))?.quoteResponse?.result?.[0]?.quoteType;
  if (quoteType && quoteType !== "EQUITY") return null;
  // Restricted quotes do not establish the asset class. Only require the
  // fallback check if the run actually returned a financial response.
  const current = parse(capture)?.timeseries?.result;
  const results = Array.isArray(current) ? [...current] : [];
  const rows = db.prepare(`SELECT body_text FROM yahoo_captures WHERE run_id=? AND dataset='statements' AND scope_key=?
    AND http_status=200 AND (instr(body_text,'EQ2CG') OR instr(body_text,'TotalRevenue'))`);
  for (const row of rows.iterate(runId, task.scopeKey)) {
    const saved = readJson(String(row.body_text))?.timeseries?.result;
    if (Array.isArray(saved)) results.push(...saved);
  }
  if (!quoteType && !results.length) return null;
  try {
    const result = results
      .filter((r) => validIdentity(r, task) && Array.isArray(r?.meta?.type))
      .map((r) => Object.fromEntries(revenueKeys.filter((k) => r.meta.type.includes(k)).map((k) => [k, r[k]])));
    requireYahooRevenue(parseYahooFundamentalsResponse({ timeseries: { result } }, revenueKeys));
    return null;
  } catch (e) {
    return symbol + " missing revenue: " + (e instanceof Error ? e.message : "invalid observations");
  }
}

function parse(capture: Capture) {
  return readJson(capture.bodyText);
}
function readJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function validOptions(result: any, task: YahooTask, symbol: string): boolean {
  if (String(result?.underlyingSymbol).toUpperCase() !== symbol || !Array.isArray(result?.options)) return false;
  const dates = result.expirationDates;
  if (
    !Array.isArray(dates) ||
    !dates.every((d: unknown) => Number.isSafeInteger(d) && Number(d) > 0 && Number(d) <= 8640000000000)
  )
    return false;
  const ids = new Set<string>();
  const actual = new Set<number>();
  for (const chain of result.options) {
    if (!dates.includes(chain?.expirationDate) || actual.has(chain.expirationDate)) return false;
    if (task.variant !== "root" && chain.expirationDate !== Number(task.request.query?.date)) return false;
    const dateCode = new Date(chain.expirationDate * 1000).toISOString().slice(2, 10).replaceAll("-", "");
    actual.add(chain.expirationDate);
    if (!Array.isArray(chain.calls) || !Array.isArray(chain.puts) || (!chain.calls.length && !chain.puts.length))
      return false;
    for (const [side, legs] of [
      ["C", chain.calls],
      ["P", chain.puts],
    ] as const) {
      for (const leg of legs) {
        const id = leg?.contractSymbol;
        if (typeof id !== "string" || !id.trim() || ids.has(id) || leg.expiration !== chain.expirationDate)
          return false;
        const parsed = /^.+(\d{6})([CP])\d{8}$/.exec(id);
        if (!parsed || parsed[1] !== dateCode || parsed[2] !== side) return false;
        ids.add(id);
      }
    }
  }
  return task.variant === "root" ? dates.length > 0 : actual.has(Number(task.request.query?.date));
}

function hasBusinessValue(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "string") return !!value.trim();
  if (typeof value !== "object") return typeof value === "boolean" || Number.isFinite(value);
  return Object.entries(value).some(
    ([key, v]) =>
      !/^(meta|metadata|symbol|error|lang|status|ok|count|start|total|offset|timestamp|version|maxAge)$/i.test(key) &&
      hasBusinessValue(v),
  );
}

export function businessError(task: YahooTask, capture: Capture): string | null {
  const data = parse(capture);
  const symbol = task.scopeKey.slice(7).toUpperCase();
  const matches = (row: any) => typeof row?.symbol === "string" && row.symbol.toUpperCase() === symbol;
  const invalid = `empty, malformed or mismatched ${task.dataset} response for ${task.scopeKey} ${task.variant}`;
  const finance = data?.finance?.result;
  switch (task.dataset) {
    case "quote": {
      const result = data?.quoteResponse?.result?.[0];
      return matches(result) && [result.regularMarketPrice, result.price, result.bid, result.ask].some(Number.isFinite)
        ? null
        : invalid;
    }
    case "summary": {
      const modules = data?.quoteSummary?.result?.[0];
      return modules &&
        Object.entries(modules).some(
          ([key, v]) => String(task.request.query?.modules).split(",").includes(key) && hasBusinessValue(v),
        ) &&
        (!modules.price?.symbol || matches(modules.price))
        ? null
        : invalid;
    }
    case "options":
      return validOptions(data?.optionChain?.result?.[0], task, symbol) ? null : invalid;
    case "chart": {
      const result = data?.chart?.result?.[0];
      const interval = task.request.query?.interval;
      const granularity = result?.meta?.dataGranularity;
      if (!matches(result?.meta) || !(granularity === interval || (interval === "60m" && granularity === "1h")))
        return invalid;
      const times = result.timestamp;
      const query = task.request.query!;
      const prices = result.indicators?.quote?.[0]?.close;
      if (
        !Array.isArray(times) ||
        !times.some((t, i) => Number.isFinite(prices?.[i]) && t >= Number(query.period1) && t < Number(query.period2))
      ) {
        return "no in-window bars";
      }
      return null;
    }
    case "calendar":
      return Array.isArray(finance?.[0]?.documents?.[0]?.rows ?? finance?.[0]?.rows) ? null : invalid;
    case "lookup":
      return Array.isArray(finance?.[0]?.documents) ? null : invalid;
    case "peers":
      return Array.isArray(finance?.[0]?.recommendedSymbols) ? null : invalid;
    case "insights":
      return matches(finance) && Object.keys(finance).length > 1 ? null : invalid;
    case "market":
      return data?.marketSummaryResponse?.result?.length || finance?.length || data?.finance?.marketTimes?.length
        ? null
        : invalid;
    case "taxonomy":
      return data?.data?.key === task.variant.slice(task.variant.indexOf(":") + 1) ? null : invalid;
    case "dynamic":
    case "extensions":
      if (!data) return capture.contentType.includes("csv") && capture.bodyText.trim().includes("\n") ? null : invalid;
      return hasBusinessValue(data) ? null : invalid;
    default:
      return null;
  }
}

// The retention boundary advances while the queue runs. Retain the original right
// edge and shrink just the expired prefix when Yahoo supplies its current limit.
export function narrowerChart(task: YahooTask, capture: Capture, nowMs: number): YahooTask | null {
  if (task.dataset !== "chart" || capture.status !== 422) return null;
  const days = Number(/within the last (\d+) days/i.exec(capture.bodyText)?.[1]);
  const query = task.request.query!;
  if (!days || task.variant.includes(":retained")) return null;
  const start = Math.max(Number(query.period1) + 1, Math.ceil(nowMs / 1000) - days * 86400 + 3);
  if (start >= Number(query.period2)) return null;
  return makeTask({
    ...task,
    variant: task.variant + ":retained",
    parentKey: task.taskKey,
    request: { ...task.request, query: { ...query, period1: start } },
  });
}
