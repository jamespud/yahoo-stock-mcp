#!/usr/bin/env node
import { readObservations, seriesIdentity } from "../src/providers/yahoo-observations.js";
import { assertIntradayParity } from "./yahoo-contracts.js";
import { missingCoreValues } from "./yahoo-coverage-baseline.js";
import { writeFileSync } from "node:fs";
import { httpFetch } from "../src/providers/http.js";
import { hasData, revenuePeriod } from "./yahoo-verifier-business.js";
import { isValidIsoDate } from "../src/validation.js";
import { YAHOO_SERIES_SPECS } from "../src/providers/yahoo-financial-catalog.js";
import { YAHOO_SUMMARY_ALL_MODULES } from "../src/providers/yahoo-financial-catalog.js";
import { fetchYahooIntradayBars } from "../src/providers/yahoo.js";
import { makeTask } from "../src/providers/yahoo-contracts.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";

const args = process.argv.slice(2);
const outputIndex = args.indexOf("--output");
const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : null;
const nowMs = Date.now();
const blockers: string[] = [];
function dateArg(name: string, fallback: string) {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const value = args[i + 1];
  if (!value || !isValidIsoDate(value)) throw new Error("Invalid " + name);
  return value;
}
// Use seven complete UTC days to avoid comparing a still-changing trading session.
const day = 86400000;
const to = dateArg("--to", new Date(nowMs - day).toISOString().slice(0, 10));
const from = dateArg("--from", new Date(Date.parse(to) - 6 * day).toISOString().slice(0, 10));
if (from > to) throw new Error("--from must precede or equal --to");
const p1 = Date.parse(from) / 1000;
const p2 = Date.parse(to) / 1000 + 86400;
const period2 = Math.floor(nowMs / 1000);

function batches(keys: readonly string[]): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  for (const key of keys) {
    const next = [...cur, key];
    const u = new URL("https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/AAPL");
    u.searchParams.set("type", next.join(","));
    u.searchParams.set("period1", "0");
    u.searchParams.set("period2", String(period2));
    if (cur.length >= 55 || Buffer.byteLength(u.toString()) > 6000) {
      out.push(cur);
      cur = [key];
    } else cur = next;
  }
  if (cur.length) out.push(cur);
  return out;
}

const coreKeys = YAHOO_SERIES_SPECS.map((s) => s.key);
const keyBatches = batches(coreKeys);
const financial: Record<string, any> = {};
for (const symbol of ["AAPL", "MSFT", "JPM", "BRK-B", "0700.HK"]) {
  const returned = new Set<string>();
  const withValues = new Set<string>();
  const revenue = new Set<string>();
  let requests = 0;
  let non200 = 0;
  for (const batch of keyBatches) {
    const u = new URL(
      `https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}`,
    );
    u.searchParams.set("type", batch.join(","));
    u.searchParams.set("period1", "0");
    u.searchParams.set("period2", String(period2));
    const r = await httpFetch(u.toString(), {
      headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
    });
    requests++;
    if (!r.ok) {
      non200++;
      await r.text();
      continue;
    }
    const j: any = await r.json();
    if (j?.timeseries?.error || !Array.isArray(j?.timeseries?.result)) {
      blockers.push(symbol + " invalid timeseries response");
      continue;
    }
    for (const row of readObservations(symbol, j.timeseries.result, batch))
      if (Date.parse(row.date) / 1000 >= 0 && Date.parse(row.date) / 1000 < period2) withValues.add(row.key);
    for (const result of j.timeseries.result) {
      if (!Array.isArray(result?.meta?.type) || !seriesIdentity(result, symbol, result.meta.type[0])) {
        if (!blockers.includes(symbol + " wrong financial identity"))
          blockers.push(symbol + " wrong financial identity");
        continue;
      }
      for (const t of result?.meta?.type ?? []) {
        if (batch.includes(t)) returned.add(t);
      }
      for (const [k, v] of Object.entries(result ?? {})) {
        if (k === "meta" || k === "timestamp" || !Array.isArray(v)) continue;
        if (!batch.includes(k) || !result.meta.type.includes(k)) continue;
        const period = revenuePeriod(k, v, 0, period2);
        if (period) revenue.add(period);
      }
    }
  }
  const missingValues = missingCoreValues(symbol, withValues);
  if (missingValues.length)
    blockers.push(
      symbol + " lost coverage: " + withValues.size + " valued, missing " + missingValues.slice(0, 5).join(","),
    );
  if (non200 || returned.size !== coreKeys.length || !withValues.size || !revenue.has("12M") || !revenue.has("3M"))
    blockers.push(symbol + " incomplete core financials or annual/quarterly revenue");
  financial[symbol] = {
    revenue: [...revenue],
    requests,
    non200,
    requestedCoreKeys: coreKeys.length,
    returnedMetaKeys: returned.size,
    withFiniteValues: withValues.size,
    missingValues,
    missingReturnedMeta: coreKeys.filter((k) => !returned.has(k)).length,
  };
}

const transport = new YahooCaptureTransport();
const summary: Record<string, any> = {};
for (const symbol of ["AAPL", "0700.HK", "7203.T", "SPY", "BTC-USD"]) {
  const task = makeTask({
    dataset: "summary",
    scopeKey: `symbol:${symbol}`,
    variant: "45-modules",
    request: {
      host: "query1.finance.yahoo.com",
      method: "GET",
      path: `/v10/finance/quoteSummary/${encodeURIComponent(symbol)}`,
      query: { modules: YAHOO_SUMMARY_ALL_MODULES.join(","), formatted: "false", lang: "en-US", region: "US" },
    },
  });
  const c = await transport.capture(task);
  let modules: string[] = [];
  try {
    const j = JSON.parse(c.bodyText);
    const result = j.quoteSummary?.result?.[0] ?? {};
    const ids = [result.price?.symbol, result.quoteType?.symbol].filter((x) => x != null);
    if (j.quoteSummary?.error || !ids.length || ids.some((id) => id !== symbol))
      blockers.push(symbol + " summary identity");
    modules = YAHOO_SUMMARY_ALL_MODULES.filter((key) => hasData(result[key]));
  } catch {}
  if (c.status !== 200 || !modules.length || !c.leaves.length) blockers.push(symbol + " empty or failed summary");
  summary[symbol] = { status: c.status, leaves: c.leaves.length, modules: modules.length, moduleNames: modules };
}

const intraday: Record<string, any> = {};
for (const interval of ["1m", "5m"] as const) {
  const app = await fetchYahooIntradayBars("AAPL", interval, from, to);
  const u = new URL("https://query1.finance.yahoo.com/v8/finance/chart/AAPL");
  u.searchParams.set("interval", interval);
  u.searchParams.set("period1", String(p1));
  u.searchParams.set("period2", String(p2));
  u.searchParams.set("includePrePost", "false");
  const r = await httpFetch(u.toString(), {
    headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
  });
  const j: any = await r.json();
  const result = j.chart?.result?.[0];
  if (!r.ok || j.chart?.error || result?.meta?.symbol !== "AAPL" || result?.meta?.dataGranularity !== interval)
    blockers.push(interval + " invalid chart");
  const bars = result?.indicators?.quote?.[0];
  const reference = (result?.timestamp ?? []).flatMap((ts: number, i: number) =>
    Number.isSafeInteger(ts) && ts >= p1 && ts < p2 && Number.isFinite(bars?.close?.[i])
      ? [
          {
            ts: new Date(ts * 1000).toISOString().slice(0, 19) + "Z",
            open: bars.open?.[i] ?? null,
            high: bars.high?.[i] ?? null,
            low: bars.low?.[i] ?? null,
            close: bars.close[i],
            volume: bars.volume?.[i] ?? null,
            source: "yahoo",
          },
        ]
      : [],
  );
  try {
    assertIntradayParity(reference, app);
  } catch (error) {
    blockers.push(interval + " " + String(error));
  }
  const ref = new Set<string>(reference.map((bar: { ts: string }) => bar.ts));
  const appSet = new Set(app.map((b) => b.ts));
  const missing = [...ref].filter((t) => !appSet.has(t));
  const extra = [...appSet].filter((t) => !ref.has(t));
  if (
    !ref.size ||
    missing.length ||
    extra.length ||
    appSet.size !== app.length ||
    app.some((b) => !Number.isFinite(b.close))
  )
    blockers.push(interval + " empty or mismatched intraday bars");
  intraday[interval] = {
    from,
    to,
    app: app.length,
    directFiltered: ref.size,
    missing: missing.length,
    extra: extra.length,
    sameTimestampSet: ref.size > 0 && missing.length === 0 && extra.length === 0,
  };
}

const report = {
  blockers,
  exitCode: blockers.length ? 1 : 0,
  date: new Date(nowMs).toISOString(),
  financialMatrix: {
    coreKeys: coreKeys.length,
    batches: keyBatches.length,
    symbols: financial,
    allSymbolsReturnedAllCore: Object.values(financial).every((x: any) => x.missingReturnedMeta === 0),
  },
  crossMarketSummary: summary,
  intradayPagination: intraday,
};
if (outputPath) writeFileSync(outputPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.exitCode;
