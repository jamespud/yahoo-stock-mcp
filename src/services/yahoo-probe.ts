import { probeTasksForMarket } from "../providers/yahoo-catalog.js";
import type { Capture, YahooTask } from "../providers/yahoo-contracts.js";
import { mappingOf, seedCatalog } from "../providers/yahoo-series.js";
import { YahooCaptureTransport } from "../providers/yahoo-transport.js";
import { readSeriesPage } from "./yahoo-backfill.js";
import { validateManifest, type RunYahooOptions } from "./yahoo-full.service.js";

interface Evidence {
  outcome: "complete" | "limited" | "failed";
  detail: string;
}

interface ProbeCheck extends Evidence {
  status: number | "unverified";
}

export interface ProbeResult {
  market: string;
  status: Evidence["outcome"] | "unverified";
  businessWrites: 0;
  completedPrefix: number;
  diagnostics: string[];
  checks: Array<ProbeCheck & { variant: string; host: string; path: string }>;
  /** HTTP attempts including anonymous session setup, redirects and retries. */
  requestsUsed: number;
  /** Bytes of redacted captures, excluding cookie and crumb exchanges. */
  bytes: number;
}

const complete = (detail: string): Evidence => ({ outcome: "complete", detail });
const failed = (detail: string): Evidence => ({ outcome: "failed", detail });
const limited = (detail: string): Evidence => ({ outcome: "limited", detail });

function knownValues(task: YahooTask, capture: Capture): Evidence {
  const page = readSeriesPage({ ...task, scopeKey: "symbol:AAPL" }, capture);
  const fields = seedCatalog();
  const missing: string[] = [];
  const verified: string[] = [];
  for (const [key, name] of [
    ["EQT07_12M", "TotalRevenue"],
    ["shares_out", "SharesOutstanding"],
  ]) {
    const field = fields.get(key);
    if (!field || mappingOf(field) !== name) return failed(`invalid template mapping for ${key}`);
    const values = page.observations.filter(
      (row) => row.key === key && (key === "shares_out" ? row.basis === "shares" : row.basis === "restated"),
    );
    if (page.invalid.has(key) || !values.length) missing.push(key);
    else verified.push(`${key} (${name}): ${values.length} values`);
  }
  return missing.length
    ? failed(`missing or invalid known values: ${missing.join(", ")}`)
    : complete(verified.join(", "));
}

function hasQuote(row: any): boolean {
  const price = row?.regularMarketPrice;
  return typeof row?.symbol === "string" && !!row.symbol.trim() && Number.isFinite(price?.raw ?? price);
}

function verify(task: YahooTask, capture: Capture, nowMs: number): Evidence {
  const { status } = capture;
  if ([401, 403, 404, 410, 422, 429, 451].includes(status)) return limited(`HTTP ${status}`);
  if (status !== 200 || capture.error) return failed(status ? `HTTP ${status} capture failed` : "transport failed");
  let body;
  try {
    body = JSON.parse(capture.bodyText);
  } catch {
    return failed("invalid JSON");
  }
  const error =
    body?.finance?.error ??
    body?.marketSummaryResponse?.error ??
    body?.quoteSummary?.error ??
    body?.chart?.error ??
    body?.timeseries?.error ??
    body?.error;
  if (error) {
    return /unauthorized|forbidden|too many requests/i.test(error.code)
      ? limited("access restricted")
      : failed("Yahoo response error");
  }
  switch (task.variant) {
    case "market-summary": {
      const rows = body?.marketSummaryResponse?.result;
      return Array.isArray(rows) && rows.some(hasQuote) ? complete("market quotes") : failed("missing market prices");
    }
    case "market-time": {
      const groups = body?.finance?.marketTimes ?? body?.finance?.result;
      const times = Array.isArray(groups) ? groups.flatMap((group) => group?.marketTime ?? group) : [];
      const valid = times.some(
        (row) =>
          (!row?.id || String(row.id).toUpperCase() === task.request.query?.market) &&
          Date.parse(row?.open) < Date.parse(row?.close),
      );
      return valid ? complete("market hours") : failed("missing or mismatched market hours");
    }
    case "screener-day-gainers": {
      const quotes = body?.finance?.result?.[0]?.quotes;
      return Array.isArray(quotes) && quotes.some(hasQuote)
        ? complete("day gainers")
        : failed("missing screener quotes");
    }
    case "template-aapl": {
      const price = body?.quoteSummary?.result?.[0]?.price;
      return hasQuote(price) && price.symbol.toUpperCase() === "AAPL"
        ? complete("AAPL price.regularMarketPrice")
        : failed("missing or mismatched AAPL price");
    }
    case "chart-window-aapl": {
      const chart = body?.chart?.result?.[0];
      const meta = chart?.meta;
      const close = chart?.indicators?.quote?.[0]?.close;
      if (
        meta?.symbol !== "AAPL" ||
        meta.dataGranularity !== "1d" ||
        (meta.range && meta.range !== "5d") ||
        !Array.isArray(chart.timestamp) ||
        !Array.isArray(close)
      )
        return failed("invalid AAPL daily chart");
      const bars = chart.timestamp.filter(
        (t: number, i: number) =>
          Number.isSafeInteger(t) && t * 1000 >= nowMs - 5 * 86400000 && t * 1000 <= nowMs && Number.isFinite(close[i]),
      );
      return bars.length
        ? complete(`AAPL 5d: ${bars.length} in-window daily closes`)
        : failed("no AAPL closes in 5d window");
    }
    case "known-value-aapl":
      return knownValues(task, capture);
    default:
      return failed("unknown probe control");
  }
}

class BudgetReached extends Error {}

function transportError(error: unknown): ProbeCheck {
  // Never return an exception containing a crumb, a cookie or a proxy URL.
  const message = error instanceof Error ? error.message : String(error);
  const code = /\bHTTP\s+([45]\d\d)\b/i.exec(message)?.[1];
  if (code) {
    const status = Number(code);
    const outcome = [401, 403, 429, 451].includes(status) ? limited : failed;
    return { status, ...outcome(`HTTP ${status}`) };
  }
  const restricted = /unauthorized|forbidden|no cookie from fc\.yahoo\.com/i.test(message);
  const evidence = restricted ? limited("access restricted") : failed("transport failed");
  return { status: "unverified", ...evidence };
}

export async function probe(
  market: string,
  options: RunYahooOptions & {
    startIndex?: number;
    onAttempt?: (host: string) => void;
    onResponseBytes?: (bytes: number) => void;
    onThrottle?: (host: string, retryAt: number) => void;
  } = {},
): Promise<ProbeResult> {
  const result: ProbeResult = {
    market: market.trim().toUpperCase(),
    status: "complete",
    businessWrites: 0,
    checks: [],
    diagnostics: [],
    completedPrefix: options.startIndex ?? 0,
    requestsUsed: 0,
    bytes: 0,
  };
  if (!result.market) return { ...result, status: "failed", diagnostics: ["market is required"] };
  const manifest = validateManifest({ probeMarkets: [result.market], includeDiscovery: false });
  const now = options.now ?? Date.now;
  const start = now();
  const tasks = probeTasksForMarket(result.market, manifest.lang, start);
  if (
    !Number.isSafeInteger(result.completedPrefix) ||
    result.completedPrefix < 0 ||
    result.completedPrefix > tasks.length
  ) {
    throw new Error("Invalid probe startIndex");
  }
  const transport = options.transport ?? new YahooCaptureTransport({ now });
  const native = transport instanceof YahooCaptureTransport && transport.capture === YahooCaptureTransport.prototype.capture
    ? transport : undefined;
  const priorBytes = native?.onResponseBytes;
  const priorHook = transport.beforeRequest;
  const priorSignal = transport.signal;
  const timeBudget = options.timeBudgetMs ?? 20_000;
  const deadline = AbortSignal.timeout(Math.max(0, timeBudget));
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;

  function stopReason(): string | undefined {
    options.checkDeadline?.();
    if (signal.aborted || now() - start >= timeBudget) return "interrupted or time budget reached";
    if (options.maxBytes != null && result.bytes >= options.maxBytes) return "byte budget reached";
    if (options.maxRequests != null && result.requestsUsed >= options.maxRequests) return "request budget reached";
  }

  function recordIssue(evidence: Evidence, variant?: string) {
    if (evidence.outcome === "complete") return;
    if (result.status !== "failed") result.status = evidence.outcome;
    result.diagnostics.push(variant ? `${variant}: ${evidence.detail}` : evidence.detail);
  }

  function reserveAttempt(host: string) {
    const reason = stopReason();
    if (reason) throw new BudgetReached(reason);
    try {
      options.onAttempt?.(host);
    } catch (error) {
      if (error instanceof Error && /^YAHOO_(REQUEST|BYTE)_BUDGET_EXHAUSTED$/.test(error.message)) {
        throw new BudgetReached("shared probe budget reached");
      }
      throw error;
    }
    result.requestsUsed++;
  }

  transport.signal = signal;
  if (native && options.onResponseBytes) native.onResponseBytes = options.onResponseBytes;
  try {
    for (let index = result.completedPrefix; index < tasks.length; index++) {
      const task = tasks[index];
      let host = task.request.host;
      let check: ProbeCheck;
      let delay = 60_000;
      try {
        if (native) {
          transport.beforeRequest = (name) => {
            host = name;
            reserveAttempt(name);
          };
        } else {
          // A capture-only adapter represents exactly one request.
          reserveAttempt(host);
        }
        const capture = await transport.capture(task, { runId: "probe", dynamic: false });
        if (!native) options.onResponseBytes?.(capture.byteLength);
        result.bytes += capture.byteLength;
        check = { status: capture.status, ...verify(task, capture, start) };
      } catch (error) {
        if (error instanceof BudgetReached || signal.aborted) {
          const reason = error instanceof BudgetReached ? error.message : "interrupted or time budget reached";
          recordIssue(limited(reason), task.variant);
          break;
        }
        if (error instanceof Error && error.message === "YAHOO_HOST_COOLDOWN") {
          recordIssue(limited("host cooldown"), task.variant);
          break;
        }
        check = transportError(error);
        const info = error as { host?: string; retryAfterMs?: number };
        if (typeof info?.host === "string" && /^(?:[a-z0-9-]+\.)+yahoo\.com$/.test(info.host)) host = info.host;
        if (typeof info?.retryAfterMs === "number" && Number.isSafeInteger(info.retryAfterMs) && info.retryAfterMs >= 0)
          delay = info.retryAfterMs;
      }
      result.checks.push({ variant: task.variant, host, path: task.request.path, ...check });
      recordIssue(check, task.variant);
      if (options.maxBytes != null && result.bytes > options.maxBytes) {
        recordIssue(limited("byte budget exceeded"));
        break;
      }
      if (check.status === 429) {
        options.onThrottle?.(host, now() + delay);
        break;
      }
      if (check.outcome === "complete" && result.completedPrefix === index) result.completedPrefix++;
    }
  } finally {
    transport.beforeRequest = priorHook;
    if (native) native.onResponseBytes = priorBytes;
    transport.signal = priorSignal;
  }
  return result;
}
