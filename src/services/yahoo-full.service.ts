import { expandYahooFundamentalTypes, YAHOO_FUNDAMENTAL_TYPES, YAHOO_SUMMARY_MODULES } from "../providers/yahoo.js";
import { sqliteDatabase } from "../storage/sqlite.js";
import { currentCatalog, keysDue, pinnedKeys, registrySummary, type TemplateEvidence } from "../storage/yahoo-registry.js";
import { parseTemplate, templateLinks, embeddedTypes } from "../providers/yahoo-template-parser.js";
import { readSeriesPage, retryOmissions } from "./yahoo-backfill.js";
import { decodeScreenJson } from "../providers/yahoo-criteria.js";
import { readJson, businessError, financialPage, narrowerChart, revenueGap } from "./yahoo-validation.js";
import { marketSessions, recordSessions, scopeRefresh, sessionAt, type Refresh } from "./yahoo-refresh-clock.js";
import { backgroundTurn, nextDispatch, recordDispatch, streamDeadline } from "./yahoo-scheduler.js";
import { listingMarket, screenPage, searchPage } from "./yahoo-pages.js";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  CATALOG_VERSION,
  isDiagnostic,
  buildCatalogTasks,
  needsSeriesPlan,
  withTradingHours,
  taskLayer,
  applyScopeFilters,
  batchFinancialKeys,
  describeCatalog,
} from "../providers/yahoo-catalog.js";
import {
  makeTask,
  stableRequestKey,
  type Capture,
  type Manifest,
  type RunReport,
  type TaskStatus,
  type YahooRequestSpec,
  type YahooTask,
} from "../providers/yahoo-contracts.js";
import { MIN_YAHOO_RETRY_MS, YahooCaptureTransport, flattenResponseText, hasSensitiveText, isReadableAsset } from "../providers/yahoo-transport.js";
import { captureYahooStreamWindow, streamCaptureRecord } from "../providers/yahoo-stream.js";
import {
  acquireYahooRun, releaseYahooRun, getYahooRetryAt, setYahooRetryAt,
  setYahooHostRetryAt, getYahooRunRetryAt,
  addYahooTasks,
  countPendingYahooTasks,
  createYahooRun,
  finishYahooRun,
  getYahooRun,
  getYahooRunCounts,
  hasRetryableYahooFailure,
  listYahooTasks,
  listYahooDatasets,
  markYahooTask,
  readYahooIssues,
  recoverYahooQueue,
  saveYahooCapture,
  yahooDigestAlreadySeen,
  updateYahooRunLimits,
} from "../storage/yahoo-full.js";
import { cancelUnsentFallback, groupRemaining, recordReceivedBytes, reserve as reserveAttempt } from "../storage/yahoo-budget.js";
import { claim, release, renewForSend, type Lease } from "../storage/yahoo-work.js";
import { freezeMembers, saveScreenEvidence } from "../storage/yahoo-members.js";
import { readObjectByDigest } from "../storage/yahoo-objects.js";

const FORBIDDEN_PATH_PART_RE = /(?:^|\/)(?:account|accounts|login|logout|signin|signout|subscribe|subscription|order|orders|trade|trading|buy|sell|watchlist|portfolio|delete|remove|update|create|save|oauth|consent|privacy|cookie|cookies|collect|telemetry|beacon|ads|ad[sd]?|pixel|track|graphql)(?:\/|$)/i;
const STATIC_SUFFIX_RE = /\.(?:js|mjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|map|html?)$/i;
const API_PATH_RE = /(?<![A-Za-z0-9._-])\/(?:v\d+\/finance|ws\/|xhr\/)[A-Za-z0-9_./%-]+(?:\?[A-Za-z0-9_=&.,%:+-]+)?/g;
const ABSOLUTE_RE = /https?:\/\/(?:query1\.finance\.yahoo\.com|query2\.finance\.yahoo\.com|finance\.yahoo\.com)\/[A-Za-z0-9_./%?=&,:+-]+/g;
const SCRIPT_RE = /<script[^>]+src=["']([^"']+)["']/gi;

export interface DiscoveredCandidate {
  source: string;
  host: string;
  method: "GET";
  path: string;
  query: Record<string, string>;
  terminal?: string;
}

export interface StockPlan {
  full?: boolean;
  from: string;
  intraday?: string;
  compact?: { newsCount: number };
  sector?: { code: string; members: boolean };
  register?: { symbol: string; id: number | null };
}

// Restrict the existing catalog before persistence. Request identities must
// reflect the actual query so that a narrow fetch cannot satisfy a wider one.
export function stockTasks(tasks: YahooTask[], stock: StockPlan, now: number): YahooTask[] {
  const light = stock.compact;
  const selected: YahooTask[] = [];
  for (const task of tasks) {
    const query = task.request.query!;
    const replace = (params: NonNullable<typeof query>) => selected.push(makeTask({
      ...task, request: { ...task.request, query: { ...query, ...params } },
    }));
    if (task.dataset === "chart") {
      if (query.interval === "1d") {
        selected.push(...applyScopeFilters([task], {from: stock.from}));
      } else if (query.interval === stock.intraday) {
        if (!light) selected.push(task);
        else if (task.variant.endsWith(":regular:w1"))
          replace({period1: (Math.floor(now / 86400000) - 7) * 86400});
      }
    } else if (task.dataset === "summary" && (light || stock.sector)) {
      if (task.variant === "modules:1") replace({modules: YAHOO_SUMMARY_MODULES.join(",")});
    } else if (light && task.dataset === "statements") {
      if (task.variant === "series:1") replace({type: expandYahooFundamentalTypes(YAHOO_FUNDAMENTAL_TYPES).join(",")});
    } else if (light && task.dataset === "search") {
      if (light.newsCount) replace({newsCount: light.newsCount, quotesCount: 0});
    } else selected.push(task);
  }
  if (!selected.some(task => task.dataset === "chart" && task.request.query?.interval === "1d"))
    throw new Error("stock refresh requires a valid daily window");
  return selected;
}

export interface RunYahooOptions {
  refresh?: Refresh;
  stockChart?: StockPlan;
  transport?: Pick<YahooCaptureTransport, "capture" | "beforeRequest" | "signal">;
  onCreated?: (id: string, scope: Manifest) => Promise<void>;
  signal?: AbortSignal;
  now?: () => number;
  timeBudgetMs?: number;
  checkDeadline?: () => void;
  persistDynamicDiscovery?: boolean;
  maxRequests?: number | null;
  maxBytes?: number | null;
  streamCapture?: typeof captureYahooStreamWindow;
  snapshotKey?: string;
  drainDepth?: boolean;
  onPlanned?: (id: string) => void;
}

// Use the same response-driven expansions for dispatch and the dry-run bound.
const responseChildren = new Map<string, (task: YahooTask, data: any) => YahooTask[]>([
  ["calendar", calendarChildren],
  ["taxonomy", taxonomyChildren],
  ["options", optionExpiryChildren],
]);

export function planYahooFull(manifest: Manifest, nowMs = Date.now(), tasks = buildCatalogTasks(manifest, nowMs)) {
  const byDataset: Record<string, number> = {};
  for (const task of tasks) byDataset[task.dataset] = (byDataset[task.dataset] ?? 0) + 1;
  const knownRequests = tasks.length;
  const uniqueRequests = new Set(tasks.map((task) => stableRequestKey(task.request))).size;
  const diagnostic = tasks.filter(task => isDiagnostic(manifest, task.dataset, task.variant, task.request.query?.type)).length;
  const required = knownRequests - diagnostic;
  const expandable = tasks.some(t => responseChildren.has(t.dataset) ||
    ["screener", "search", "series", "statements", "chart", "discovery-page"].includes(t.dataset));
  return {
    catalogVersion: CATALOG_VERSION,
    manifest,
    knownRequests,
    uniqueRequests,
    duplicateRequests: knownRequests - uniqueRequests,
    required,
    diagnostic,
    byDataset,
    dynamicRequests: expandable ? "unknown until pagination or discovery" : 0,
    estimation: {
      basis: "built-in catalog after frozen scope, dataset and time-window filters",
      knownRequests,
      dynamicUpperBound: expandable ? null : 0,
    },
    templateKeys: describeCatalog(false).templateKeys,
    history: manifest.fullHistory ?? manifest.strategy !== "incremental",
    floor: describeCatalog().floor,
    note: "No network and no database writes are performed by dry-run.",
  };
}

function decodeJsText(text: string): string {
  return text
    .replace(/&(?:amp|#38|#x26);/gi, "&")
    .replaceAll("\\/", "/")
    .replaceAll("\\u002F", "/")
    .replaceAll("\\u002f", "/")
    .replaceAll("\\u003A", ":");
}

function fillSample(value: string, symbol: string | null): string | null {
  if (!symbol) return value.includes("{") || value.includes("${") ? null : value;
  const filled = value
    .replaceAll("{symbol}", encodeURIComponent(symbol))
    .replaceAll("${symbol}", encodeURIComponent(symbol))
    .replaceAll("{{symbol}}", encodeURIComponent(symbol));
  return /(?:\{|\$\{)/.test(filled) ? null : filled;
}

function safeReadPath(pathname: string): boolean {
  if (FORBIDDEN_PATH_PART_RE.test(pathname)) return false;
  if (STATIC_SUFFIX_RE.test(pathname)) return false;
  if (pathname === "/v1/test/getcrumb") return false;
  return /^\/(?:v\d+\/finance\/|ws\/|xhr\/)/.test(pathname);
}

export function discoverCandidatesFromText(
  text: string,
  context: { symbol?: string | null; region?: string | null; source?: string; allowRelative?: boolean } = {}
): DiscoveredCandidate[] {
  const decoded = decodeJsText(text);
  const symbol = context.symbol ?? null;
  const found: DiscoveredCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    let url: URL;
    try {
      url = new URL(raw, "https://finance.yahoo.com/");
    } catch {
      return;
    }
    if (url.protocol !== "https:") return;
    if (!["query1.finance.yahoo.com", "query2.finance.yahoo.com", "finance.yahoo.com"].includes(url.hostname)) return;
    const path = fillSample(url.pathname, symbol);
    if (!path || !safeReadPath(path)) return;
    const safePath = path.split(/[{}]/)[0].replace(/\/+$/, "") || "/";
    const query: Record<string, string> = {};
    let unresolved = false;
    for (const [key, value] of url.searchParams.entries()) {
      if (/crumb|cookie|token|auth|session|secret|password|csrf/i.test(key)) continue;
      const filled = fillSample(value, symbol);
      if (filled == null) {
        unresolved = true;
        break;
      }
      if (key === "type" && filled.length > 300 && path.startsWith("/ws/fundamentals-timeseries/") &&
          filled.length <= 100000 && /^(?:[a-zA-Z0-9_]{1,160},)*[a-zA-Z0-9_]{1,160}$/.test(filled)) {
        query[key] = filled;
        continue;
      }
      if (filled.length > 300) {
        unresolved = true;
        break;
      }
      query[key] = filled;
    }
    if (unresolved) return;

    // Safe, documented parameter inference for routes whose literal path is emitted by
    // front-end code while required values are appended at call time.
    if (path === "/v7/finance/quote" && !query.symbols && symbol) query.symbols = symbol;
    if (path === "/v6/finance/quote/marketSummary" && !query.region && context.region) query.region = context.region;
    if (path === "/v6/finance/markettime" && !query.market && context.region) query.market = context.region;
    if (path === "/v10/finance/quoteSummary/".concat(symbol ?? "") && !query.modules) return;
    if (path === "/v1/finance/screener/predefined/saved" && !query.scrIds) return;
    if (path === "/xhr/cds" && !query.schemaId) return;
    if (path === "/xhr/earnings-event" && !(query.Tickers || query.tickers || query.quartrId)) return;

    if (query.type?.length > 300) {
      for (const batch of batchFinancialKeys(symbol ?? "",query.type.split(","))) {
        const part = new URL(url);
        part.searchParams.set("type",batch.join(","));
        const id = part.toString();
        if (!seen.has(id)) {
          seen.add(id);
          found.push({source:context.source ?? "text",host:url.hostname,method:"GET",path,
            query:{...query,type:batch.join(",")}});
        }
      }
      return;
    }
    const normalizedPath = safePath.replace(/\/[0-9a-f]{16,}(?=\/|$)/gi, "/{id}");
    const sortedQuery = Object.fromEntries(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)));
    const key = `${url.hostname}|${normalizedPath}|${new URLSearchParams(sortedQuery).toString()}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({
      source: context.source ?? "text",
      host: url.hostname,
      method: "GET",
      path,
      query: sortedQuery,
      ...(normalizedPath.includes("{id}") ? { terminal: "template-unresolved" } : {}),
    });
  };
  let remainder = decoded;
  for (const match of decoded.matchAll(ABSOLUTE_RE)) {
    add(match[0]);
    remainder = remainder.replace(match[0], " ");
  }
  if (context.allowRelative !== false) {
    for (const match of remainder.matchAll(API_PATH_RE)) add(match[0]);
  }
  return found;
}

export function extractDiscoveryAssetUrls(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  for (const match of html.matchAll(SCRIPT_RE)) {
    try {
      const url = new URL(match[1], baseUrl);
      if (url.protocol !== "https:") continue;
      if (!["finance.yahoo.com", "s.yimg.com", "static.yahoo.com"].includes(url.hostname)) continue;
      if (!isReadableAsset(url.pathname)) continue;
      out.push(url.toString());
    } catch {
      // Ignore malformed script URLs from untrusted HTML.
    }
  }
  return [...new Set(out)].slice(0, 200);
}

function taskFromCandidate(
  candidate: DiscoveredCandidate,
  scopeKey: string,
  parentKey: string
): YahooTask | null {
  if (candidate.terminal === "template-unresolved") return null;
  const variantHash = createHash("sha256")
    .update(JSON.stringify([candidate.host, candidate.path, candidate.query]))
    .digest("hex")
    .slice(0, 12);
  const request: YahooRequestSpec = {
    host: candidate.host,
    method: "GET",
    path: candidate.path,
    query: candidate.query,
    purpose: "business",
  };
  return makeTask({
    dataset: "dynamic",
    scopeKey,
    variant: `discovered:${variantHash}`,
    request,
    parentKey,
    dynamic: true,
  });
}

function findIndustryKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) findIndustryKeys(item, out);
    return out;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if ((key === "industries" || key === "subIndustries") && Array.isArray(child)) {
      for (const item of child) {
        if (typeof item === "string") out.add(item);
        else if (item && typeof item === "object") {
          const k = (item as any).key ?? (item as any).industryKey ?? (item as any).id;
          if (typeof k === "string" && k.trim()) out.add(k.trim());
        }
      }
    } else {
      findIndustryKeys(child, out);
    }
  }
  return out;
}

function rootSymbolFromTask(task: YahooTask): string | null {
  const m = /^symbol:(.+)$/.exec(task.scopeKey);
  return m ? m[1] : null;
}

function optionExpiryChildren(task: YahooTask, data: any): YahooTask[] {
  if (task.variant !== "root") return [];
  const result = data?.optionChain?.result?.[0];
  if (!result) return [];
  const listed = new Set<number>((result.options ?? []).map((o: any) => Number(o.expirationDate)).filter(Number.isFinite));
  const dates: number[] = (result.expirationDates ?? []).map(Number).filter(Number.isFinite);
  const out: YahooTask[] = [];
  for (const date of dates) {
    if (listed.has(date)) continue;
    out.push(makeTask({
      dataset: "options",
      scopeKey: task.scopeKey,
      variant: `expiry:${date}`,
      parentKey: task.taskKey,
      request: {
        host: task.request.host,
        method: "GET",
        path: task.request.path,
        query: { ...task.request.query, date },
      },
    }));
  }
  return out;
}

function calendarChildren(task: YahooTask, data: any): YahooTask[] {
  const rows = data?.finance?.result?.[0]?.documents?.[0]?.rows ?? data?.finance?.result?.[0]?.rows ?? [];
  const body = (task.request.body ?? {}) as any;
  const offset = Number(body.offset ?? 0);
  const size = Number(body.size ?? 50);
  if (!Array.isArray(rows) || rows.length < size) return [];
  return [makeTask({
    dataset: "calendar",
    scopeKey: task.scopeKey,
    variant: task.variant.replace(/:(\d+)$/, `:${offset + rows.length}`),
    parentKey: task.taskKey,
    request: { ...task.request, body: { ...body, offset: offset + rows.length } },
  })];
}

function universeSeedChildren(
  task: YahooTask,
  members: Array<{ id: string; symbol: string; market: string; asset: string }>
): YahooTask[] {
  if (!task.scopeKey.startsWith("universe:")) return [];
  const market = /^universe:([^:]+)/.exec(task.scopeKey)?.[1]?.toUpperCase() ?? "";
  const seen = new Set<string>();
  const out: YahooTask[] = [];
  for (const member of members) {
    if (member.asset.toUpperCase() !== "EQUITY") continue;
    if (market && member.market.toUpperCase() !== market) continue;
    const symbol = member.symbol.trim();
    if (!symbol) continue;
    const variant = market && market !== "US" ? `symbol:${symbol}@${market}` : `symbol:${symbol}`;
    if (seen.has(member.id)) continue;
    seen.add(member.id);
    out.push(makeTask({
      dataset: "symbol-seed",
      scopeKey: "global:universe",
      variant,
      parentKey: task.taskKey,
      dynamic: true,
      request: {
        host: "query1.finance.yahoo.com",
        method: "GET",
        path: `/__symbol_seed__/${encodeURIComponent(symbol)}`,
        query: { region: market, memberId: member.id },
        purpose: "business",
      },
    }));
  }
  return out;
}

// An L1 quote addresses a symbol, not a listing. Resolve against this run's
// frozen directory (or its pinned close-refresh version), never today's head.
function universeQuoteError(db: any, runId: string, market: string, prior: string | undefined, capture: Capture, data: any) {
  const row = data?.quoteResponse?.result?.[0];
  const symbol = capture.scopeKey.slice(7).toUpperCase();
  const members = db.prepare(`SELECT market,exchange,asset FROM yahoo_members
    WHERE version_id=COALESCE((SELECT id FROM yahoo_member_versions
      WHERE run_id=? AND scope_key=? ORDER BY rowid DESC LIMIT 1),?)
    AND symbol=? AND market=? LIMIT 2`).all(runId, "universe:" + market, prior ?? null, symbol, market);
  const member = members[0];
  if (members.length !== 1 ||
      (row.exchange != null && String(row.exchange).trim().toUpperCase() !== member.exchange) ||
      (row.quoteType != null && String(row.quoteType).trim().toUpperCase() !== member.asset) ||
      [row.market, row.marketRegion].some(value => value != null && listingMarket({market: value}, member.exchange) !== market)) {
    return `quote identity disagrees with frozen directory: ${market}:${symbol}`;
  }
  return null;
}

function taxonomyChildren(task: YahooTask, data: any): YahooTask[] {
  if (!task.request.path.startsWith("/v1/finance/sectors/")) return [];
  const keys = findIndustryKeys(data);
  const out: YahooTask[] = [];
  for (const key of keys) {
    out.push(makeTask({
      dataset: "taxonomy",
      scopeKey: task.scopeKey,
      variant: `industry:${key}`,
      parentKey: task.taskKey,
      request: {
        host: task.request.host,
        method: "GET",
        path: `/v1/finance/industries/${encodeURIComponent(key)}`,
        query: { ...task.request.query },
      },
    }));
  }
  return out;
}

function transportStatus(capture: Capture): TaskStatus {
  if (capture.error || capture.status === 0) return "failed";
  if (capture.status >= 200 && capture.status < 300) return "complete";
  if (capture.status === 401 || capture.status === 403 || capture.status === 451) return "restricted";
  if (capture.status === 400 || capture.status === 404 || capture.status === 405 || capture.status === 410 || capture.status === 422 || capture.status >= 300 && capture.status < 400) return "limited";
  return "failed";
}

function errorFromBody(data: any): { code?: string; description?: string } | null {
  if (!data || typeof data !== "object") return null;
  const candidates = [
    data.chart?.error,
    data.optionChain?.error,
    data.quoteSummary?.error,
    data.finance?.error,
    data.quoteResponse?.error,
    data.timeseries?.error,
  ].filter(Boolean);
  if (!candidates.length) return null;
  const first: any = candidates[0];
  return { code: first.code ?? first.name, description: first.description ?? first.message ?? JSON.stringify(first) };
}

export function prepareRun(
  db: any, manifest: Manifest, start: number, workSnapshot?: string, schedule?: Refresh, stock?: StockPlan,
  fields = currentCatalog(db, manifest.strategy),
) {
  const refresh = scopeRefresh(schedule, manifest);
  const keys = needsSeriesPlan(manifest) && !stock?.compact ? [...fields.keys()] : [];
  const plannedSeries = new Map<string, string[]>();
  for (const symbol of manifest.symbols ?? []) {
    plannedSeries.set(symbol, keys.length && manifest.strategy === "incremental"
      ? keysDue(db, symbol.toUpperCase(), keys, start) : keys);
  }
  const market = manifest.universe?.[0]?.toUpperCase();
  const prior = market && refresh?.versions[market];
  let tasks = buildCatalogTasks(manifest, start, symbol => plannedSeries.get(symbol)!);
  if (stock) {
    tasks = stockTasks(tasks, stock, start);
    if (stock.compact) {
      for (const symbol of manifest.symbols ?? []) plannedSeries.set(symbol,
        tasks.filter(t => t.dataset === "statements").flatMap(t => String(t.request.query?.type).split(",")));
    }
  }
  if (refresh) tasks = withTradingHours(tasks, manifest, start);
  if (refresh && !refresh.initial) {
    if (market && prior && !refresh.layers.includes(0)) {
      const directory = tasks.find(t => t.dataset === "screener" && t.request.method === "POST")!;
      const members = db.prepare("SELECT * FROM yahoo_members WHERE version_id=? AND market=? AND (valid_until IS NULL OR valid_until>?)").all(prior,market,start);
      tasks = members.length ? universeSeedChildren(directory, members) : [directory];
    } else if (market && !prior && !refresh.layers.includes(0)) {
      // A limited directory is not a frozen universe. Recheck membership
      // under the same budget before any symbol dispatch.
      tasks = tasks.filter(t => t.dataset === "screener" && t.request.method === "POST");
    } else tasks = tasks.filter(t => refresh.layers.includes(taskLayer(t)));
  }
  const markets = new Set([...(manifest.universe ?? []), ...(manifest.regions ?? []), ...(refresh?.markets ?? [])]);
  const versions = Object.fromEntries([...markets].map(value => {
    const region = value.toUpperCase();
    const closed = refresh?.closedMarkets.includes(region)
      ? db.prepare("SELECT version FROM yahoo_market_sessions WHERE market=? AND observed_at<=? AND closes<=? ORDER BY closes DESC LIMIT 1").get(region,start,start)
      : undefined;
    return [region, closed?.version ?? sessionAt(db,region,start)?.version ?? "unknown"];
  }));
  if (!tasks.length) throw new Error("manifest produced no Yahoo tasks");
  return {
    manifest, catalogVersion: CATALOG_VERSION, tasks, fields, plannedSeries, calendar: { versions, refresh, stock },
    stock,
    now: new Date(start).toISOString(),
    workSnapshot,
  };
}

// The timer interrupts network waits. An explicit clock check also covers
// synchronous work and promise continuations before the timer gets a turn.
export function withYahooDeadline<T extends RunYahooOptions>(options: T): T {
  if (options.timeBudgetMs == null) return options;
  const now = options.now ?? performance.now.bind(performance);
  const until = now() + options.timeBudgetMs;
  const controller = new AbortController();
  const signals = [controller.signal, AbortSignal.timeout(options.timeBudgetMs)];
  if (options.signal) signals.push(options.signal);
  return {
    ...options, timeBudgetMs: undefined, signal: AbortSignal.any(signals),
    checkDeadline() {
      if (now() >= until) controller.abort();
    },
  };
}

type DispatchTurn = { rotate: boolean; continuing: boolean };
export function runYahooFull(input: Manifest | { runId: string }, options?: RunYahooOptions): Promise<RunReport>;
export function runYahooFull(input: { runId: string }, options: RunYahooOptions, turn: DispatchTurn): Promise<RunReport | null>;
export async function runYahooFull(
  input: Manifest | { runId: string },
  options: RunYahooOptions = {},
  turn?: DispatchTurn,
): Promise<RunReport | null> {
  const now = options.now ?? Date.now;
  options = withYahooDeadline(options);
  let runId: string;
  if ("runId" in input) {
    runId = input.runId;
  } else {
    const manifest = validateManifest(input);
    const db = await sqliteDatabase();
    const plan = prepareRun(db, manifest, now(), options.snapshotKey, options.refresh, options.stockChart);
    runId = (await createYahooRun(plan, options.onPlanned)).id;
  }
  const owner = await acquireYahooRun(runId);
  try {
    if (!("runId" in input)) await options.onCreated?.(runId, input);
    return await executeRun(runId, owner, options, now, turn);
  } finally {
    await releaseYahooRun(runId, owner);
  }
}

async function executeRun(runId: string, owner: string, options: RunYahooOptions, now: () => number, turn?: DispatchTurn): Promise<RunReport | null> {
  let dispatched = false;
  let run = await getYahooRun(runId);
  if (run.catalogVersion !== CATALOG_VERSION) throw new Error("Yahoo catalog version changed. Start a new capture.");
  const drain = options.drainDepth || (["partial","success"].includes(run.status) && run.manifest.universe?.length);
  const db = await sqliteDatabase();
  const calendar = db.prepare("SELECT calendar_json FROM yahoo_runs WHERE id=?").get(runId);
  const {refresh, stock, recheck}: {refresh?: Refresh; stock?: StockPlan; recheck?: unknown} = JSON.parse(calendar?.calendar_json ?? "{}");
  const light = stock?.compact;
  const pendingWork = turn?.continuing || await recoverYahooQueue(runId);
  if (!drain && !pendingWork && ["success", "partial", "failed"].includes(run.status)) return reportFor(runId, run.startedAt);
  if (options.maxRequests !== undefined || options.maxBytes !== undefined) {
    await updateYahooRunLimits(runId, { maxRequests: options.maxRequests, maxBytes: options.maxBytes });
    run = await getYahooRun(runId);
  }
  const retryAt = await getYahooRetryAt(runId);
  if (retryAt > now()) return reportFor(runId, run.startedAt);
  if (retryAt) await setYahooRetryAt(runId, 0);
  const manifest = run.manifest;
  const seriesForMember = (symbol: string, start: number) => {
    if (!needsSeriesPlan(manifest)) return [];
    const pinned = pinnedKeys(db, runId);
    return manifest.strategy === "incremental" ? keysDue(db, symbol.toUpperCase(), pinned, start) : pinned;
  };
  const streamUntil = manifest.streamSeconds ? streamDeadline(run.startedAt, manifest.streamSeconds) : undefined;
  const transport = options.transport ?? new YahooCaptureTransport({ now });
  const throttledHosts = new Map<string, number>();
  const yieldToBackground = new Error("reserved background slot");
  transport.signal = options.signal;
  // A request remains spent even when staging or publication fails. Stored
  // bytes, the lease, capture and continuation are committed together.
  async function commit(input: Parameters<typeof saveYahooCapture>[0] & {lease: Lease; attemptIds: string[]}) {
    try {
      await saveYahooCapture({...input, now});
      return true;
    } catch (error: any) {
      release(db, input.lease, now());
      if (error.message === "YAHOO_BYTE_BUDGET_EXHAUSTED" || error.code === "ENOSPC" || error.errcode === 13) {
        const disk = error.message !== "YAHOO_BYTE_BUDGET_EXHAUSTED";
        await markYahooTask(runId, input.task, "pending", disk ? "disk-space" : "byte-budget",
          disk ? "insufficient disk space" : `increase maxBytes to at least ${run.bytesUsed + Buffer.byteLength(input.capture.bodyText)} and check market/day limits`);
        pausedForBudget = true;
        return false;
      }
      throw error;
    }
  }
  let interrupted = false;
  let pausedForBudget = false;
  const discover = manifest.includeDiscovery !== false && options.persistDynamicDiscovery !== false;

  while (true) {
    // SQLite and catalogue expansion can complete entirely in microtasks.
    // Let an expired command deadline fire before taking more work.
    if (options.signal && !options.signal.aborted) await delay(0);
    options.checkDeadline?.();
    if (options.signal?.aborted) { interrupted = true; break; }
    run = await getYahooRun(runId);
    const remainingBudget = groupRemaining(db,runId);
    // Consumers of an already paid response can make progress even when
    // the group's last HTTP slot has been spent.
    const reuseOnly = remainingBudget.maxRequests === 0 || remainingBudget.maxBytes === 0 ||
      (run.maxRequests != null && run.requestsUsed >= run.maxRequests) ||
      (run.maxBytes != null && run.bytesUsed >= run.maxBytes);
    if (turn?.rotate && dispatched &&
        !reuseOnly && await countPendingYahooTasks(runId)) {
      // Internal rotation still persists progress and releases ownership. The
      // caller only needs a report when it stops scheduling this run.
      await finishYahooRun(runId, "paused");
      return null;
    }
    const job = nextDispatch(db, now(), runId);
    const pending = job ? await listYahooTasks(runId, { statuses: ["pending"], taskKey: job.id, limit: 1, runnableAt: now() }) : [];
    if (!job || !pending.length) {
      if (streamUntil !== undefined && now() >= streamUntil) {
        const expired = await listYahooTasks(runId, { statuses: ["pending"], datasets: ["stream"], limit: 1 });
        if (expired.length) {
          await markYahooTask(runId, expired[0], "limited", "stream-expired", "subscription deadline elapsed");
          continue;
        }
      }
      pausedForBudget = (await countPendingYahooTasks(runId)) > 0;
      if (drain && !pausedForBudget && !options.signal?.aborted) {
        const queued = db.prepare(`SELECT symbol,market,layer FROM yahoo_depth_queue
          WHERE run_id=? AND expanded=0 ORDER BY layer,symbol LIMIT 1`).get(runId);
        if (queued) {
          const symbol = String(queued.symbol);
          const start = Date.parse(run.startedAt);
          const due = seriesForMember(symbol, start);
          const tasks = buildCatalogTasks({...manifest,universe:undefined,symbols:[symbol],includeDiscovery:discover},
            start,()=>due,String(queued.market)).filter(task=>taskLayer(task) === queued.layer);
          await addYahooTasks(runId,tasks,{symbol,keys:due});
          db.prepare("UPDATE yahoo_depth_queue SET expanded=1 WHERE run_id=? AND symbol=? AND market=? AND layer=?")
            .run(runId,symbol,queued.market,queued.layer);
          db.prepare("UPDATE yahoo_runs SET status='running', finished_at=NULL WHERE id=?").run(runId);
          continue;
        }
      }
      break;
    }
    const task = pending[0];
    dispatched = true;
    if (reuseOnly && (task.dataset === "symbol-seed" || task.dataset === "stream")) {
      pausedForBudget = true;
      break;
    }
    const scopeRegion = /^(?:market|universe|query):([^:]+)/.exec(task.scopeKey)?.[1];
    const inferredRegion = String(task.request.query?.region ?? scopeRegion ?? manifest.regions?.[0] ?? "US");
    const discoverySymbol = rootSymbolFromTask(task);
    if (task.dataset === "discovery-asset" && !isReadableAsset(task.request.path)) {
      await markYahooTask(runId, task, "unprobed", "excluded-asset", "not a public finance script");
      continue;
    }
    if (task.dataset === "symbol-seed") {
      const raw = task.variant.replace(/^symbol:/, "");
      const [symbol, seedMarket] = raw.includes("@") ? raw.split("@", 2) : [raw, ""];
      const start = Date.parse(run.startedAt);
      const keys = seriesForMember(symbol, start);
      const market = seedMarket || "US";
      const previous = refresh?.versions[market];
      const known = previous && db.prepare("SELECT 1 FROM yahoo_members WHERE version_id=? AND id=? AND symbol=?")
        .get(previous,task.request.query?.memberId ?? "",symbol);
      const selected = refresh && !refresh.initial && known ? refresh.layers : undefined;
      if (selected && !selected.some(layer => layer > 0)) {
        await markYahooTask(runId, task, "complete", "not-due", null);
        continue;
      }
      const expanded = buildCatalogTasks({
        symbols: [symbol], lang: manifest.lang, streamSeconds: manifest.streamSeconds,
        depth: manifest.depth ?? (manifest.streamSeconds ? 4 : manifest.datasets?.length || selected ? 3 : 1),
        datasets: manifest.datasets, from: manifest.from, to: manifest.to,
        strategy: manifest.strategy, includeDiscovery: discover,
      }, start, () => keys, seedMarket || undefined).filter(t => !selected || selected.includes(taskLayer(t)));
      if (!selected && manifest.depth == null && !manifest.datasets?.length && !manifest.streamSeconds) {
        const enqueue = db.prepare("INSERT OR IGNORE INTO yahoo_depth_queue(run_id,symbol,market,layer) VALUES (?,?,?,?)");
        for (const layer of [2,3]) enqueue.run(runId,symbol,seedMarket || "US",layer);
      }
      await addYahooTasks(runId, expanded, { symbol, keys });
      await markYahooTask(runId, task, "complete", "expanded", null);
      continue;
    }
    if (task.dataset === "stream") {
      const dispatchAt = now();
      if (!streamUntil || streamUntil <= dispatchAt) {
        await markYahooTask(runId, task, "limited", "stream-expired", "subscription deadline elapsed");
        continue;
      }
      const leftMs = streamUntil - dispatchAt;
      const seconds = Math.min(Math.ceil(leftMs / 1000), Number(/:remaining:(\d+)$/.exec(task.variant)?.[1] ?? manifest.streamSeconds));
      const lease = claim(db, runId, task, dispatchAt, seconds * 1000);
      if (!lease) {
        await markYahooTask(runId, task, "pending", "shared-work-in-progress", "another run is capturing the same request");
        pausedForBudget = true;
        break;
      }
      const symbol = rootSymbolFromTask(task) ?? manifest.symbols?.[0] ?? "";
      let streamAttempt: string;
      let window: Awaited<ReturnType<typeof captureYahooStreamWindow>>;
      options.checkDeadline?.();
      if (options.signal?.aborted) {
        release(db, lease, now());
        interrupted = true;
        break;
      }
      try {
        streamAttempt = reserveAttempt(db, lease, task.request.host, now, 0, task.taskKey);
        recordDispatch(db, job);
        const expiry = AbortSignal.timeout(Math.max(0, streamUntil - now()));
        const signal = options.signal ? AbortSignal.any([options.signal, expiry]) : expiry;
        window = await (options.streamCapture ?? captureYahooStreamWindow)(symbol, { seconds, signal, now });
        // The socket API accepts whole seconds. Its rounded-up tail lies
        // outside the requested interval and is not a missing observation.
        if (expiry.aborted && signal.reason === expiry.reason && window.closeReason === "aborted" &&
            Date.parse(window.finishedAt) >= streamUntil) {
          const cutoff = new Date(streamUntil).toISOString();
          window = { ...window, closeReason: "window-elapsed",
            gaps: window.gaps.filter(gap => gap.from < cutoff).map(gap => ({ ...gap, to: gap.to > cutoff ? cutoff : gap.to })) };
        }
      } catch (error: any) {
        release(db, lease, now());
        if (!/YAHOO_(REQUEST|BYTE)_BUDGET_EXHAUSTED/.test(error.message)) throw error;
        await markYahooTask(runId, task, "pending", "stream-budget", error.message);
        pausedForBudget = true;
        break;
      }
      const capture = await streamCaptureRecord(symbol, window, task.taskKey, task.scopeKey, task.variant);
      recordReceivedBytes(db, streamAttempt, capture.byteLength);
      // An MCP slice may end inside a longer requested stream. Preserve actual frames
      // and the gap, and schedule the remaining duration without inventing continuity.
      const elapsed = Math.max(0, Math.floor((Date.parse(window.finishedAt) - Date.parse(window.startedAt)) / 1000));
      const remaining = seconds - elapsed;
      const continuation = window.closeReason === "aborted" && remaining > 0 && now() < streamUntil
        ? makeTask({ ...task, parentKey: task.taskKey, variant: `slice:${capture.id}:remaining:${remaining}` })
        : null;
      const status: TaskStatus = capture.status === 200 ? "complete" : window.connected || continuation ? "limited" : "failed";
      const terminal = status === "complete" ? "stream-complete" : window.connected ? "stream-no-business-message-or-gap" : "stream-connect-failed";
      if (!await commit({
        attemptIds: [streamAttempt],
        runId, task, capture, status, terminal,
        issue: status === "complete" ? null : (window.errors[0] ?? (window.gaps[0]?.reason ?? "no pricing messages received")),
        attemptCount: 0, accountBytes: false, lease, children: continuation ? [continuation] : [],
      })) break;
      continue;
    }
    const lease = claim(db, runId, task, now());
    if (!lease) {
      await markYahooTask(runId, task, "pending", "shared-work-in-progress", "another run is capturing the same request");
      pausedForBudget = true;
      break;
    }
    const attemptIds: string[] = [];
    // A failed send is audit evidence, never a reusable response.
    const cached = lease.reuse?.status === 0 ? undefined : lease.reuse;
    if (reuseOnly && !cached) {
      release(db, lease, now());
      pausedForBudget = true;
      break;
    }
    let capture: Capture;
    if (cached) {
      const body = await readObjectByDigest(db, cached.digest);
      const text = body.toString("utf8");
      const flattened = flattenResponseText(text, cached.contentType);
      capture = {
        id: cached.captureId,
        taskKey: task.taskKey,
        dataset: task.dataset,
        scopeKey: task.scopeKey,
        variant: task.variant,
        method: task.request.method,
        host: task.request.host,
        path: task.request.path,
        query: Object.fromEntries(Object.entries(task.request.query ?? {}).map(([key, value]) => [key, String(value)])),
        body: task.request.body == null ? null : JSON.stringify(task.request.body),
        fetchedAt: cached.fetchedAt,
        status: cached.status,
        contentType: flattened.contentType,
        byteLength: body.byteLength,
        digest: cached.digest,
        bodyText: flattened.bodyText,
        redactedPaths: cached.redactedPaths,
        leaves: flattened.leaves,
        dynamic: cached.dynamic || Boolean(task.dynamic),
        error: cached.error,
      };
    } else {
      const priorRequest = transport.beforeRequest;
      const native = transport instanceof YahooCaptureTransport && transport.capture === YahooCaptureTransport.prototype.capture
        ? transport : undefined;
      const priorBytes = native?.onResponseBytes;
      transport.beforeRequest = (host = task.request.host) => {
        options.checkDeadline?.();
        options.signal?.throwIfAborted();
        // A long dispatch can outlast the cooldown. Only an explicit resume
        // may retry a host that already returned 429 during this dispatch.
        const until = throttledHosts.get(host);
        if (until !== undefined) {
          const retryAfterMs = Math.max(0, until - now());
          const reason = retryAfterMs ? "YAHOO_HOST_COOLDOWN" : "YAHOO_DISPATCH_THROTTLED";
          throw Object.assign(new Error(reason), {host, retryAfterMs});
        }
        // A foreground capture can span several charged sends. Check again
        // before auth, redirect or retry consumes another worker's turn.
        if (native && !job.background && attemptIds.length && backgroundTurn(db, runId, now())) {
          throw yieldToBackground;
        }
        if (native) renewForSend(db, lease, now(), native.timeoutMs);
        attemptIds.push(reserveAttempt(db, lease, host, now, 0, task.taskKey));
        if (native) recordDispatch(db, job);
      };
      try {
        // Native HTTP accounts at the point of I/O. Capture-only transports
        // need a reservation before dispatch, even if the call rejects.
        if (native) {
          native.onResponseBytes = bytes => recordReceivedBytes(db, attemptIds.at(-1)!, bytes);
        } else {
          const reserve = transport.beforeRequest;
          reserve(task.request.host);
          let fallback = true;
          transport.beforeRequest = (host) => {
            if (fallback) {
              fallback = false;
              cancelUnsentFallback(db, attemptIds.pop()!, runId, task.taskKey);
            }
            reserve(host);
          };
        }
        capture = await transport.capture(task);
        if (!native) recordReceivedBytes(db, attemptIds.at(-1)!, capture.byteLength);
        if (capture.status === 429) {
          throw Object.assign(new Error("Yahoo HTTP 429"), { host: capture.host, retryAfterMs: MIN_YAHOO_RETRY_MS });
        }
      } catch (err: any) {
        if (err === yieldToBackground) {
          release(db, lease, now());
          continue;
        }
        if (err?.message?.startsWith("STALE_LEASE:")) {
          release(db, lease, now());
          throw err;
        }
        const rateLimited = Number.isFinite(err?.retryAfterMs);
        const repeated = err?.message === "YAHOO_DISPATCH_THROTTLED";
        if (rateLimited) {
          const host = err.host ?? task.request.host;
          if (!repeated && err.message !== "YAHOO_HOST_COOLDOWN") {
            const until = now() + Math.max(MIN_YAHOO_RETRY_MS, Math.ceil(err.retryAfterMs));
            throttledHosts.set(host, until);
            await setYahooHostRetryAt(host, until);
          }
          db.prepare("UPDATE yahoo_tasks SET retry_host=? WHERE run_id=? AND task_key=?").run(host,runId,task.taskKey);
        }
        if (err?.message === "YAHOO_REQUEST_BUDGET_EXHAUSTED" || err?.message === "YAHOO_BYTE_BUDGET_EXHAUSTED" || options.signal?.aborted || rateLimited) {
          const reason = options.signal?.aborted ? "interrupted" : rateLimited ? "rate-limited" : "request-budget";
          release(db, lease, now());
          await markYahooTask(runId,task,"pending",reason,reason);
          if (rateLimited && !repeated && !options.signal?.aborted && !turn?.rotate) continue;
          pausedForBudget = true;
          break;
        }
        release(db, lease, now());
        await markYahooTask(runId, task, "failed", "transport-rejected", String(err?.message ?? err));
        continue;
      } finally {
        transport.beforeRequest = priorRequest;
        if (native) native.onResponseBytes = priorBytes;
        else if (attemptIds.length) recordDispatch(db, job, attemptIds.length);
      }

    }

    const discovery = task.request.purpose === "discovery-page" || task.request.purpose === "discovery-asset";
    if (discovery) {
      const discoveryStatus = transportStatus(capture);
      const newTasks: YahooTask[] = [];
      let template: TemplateEvidence | undefined;
      if (discoveryStatus === "complete") {
        const assets = task.request.purpose === "discovery-page"
          ? extractDiscoveryAssetUrls(capture.bodyText, `https://${capture.host}${capture.path}`)
          : [];
        if (discover) {
          const source = `https://${capture.host}${capture.path}`;
          for (const asset of templateLinks(source,capture.bodyText).slice(0,64)) {
            const u=new URL(asset);
            newTasks.push(makeTask({dataset:"discovery-asset",scopeKey:"templates:shared",
              variant:"layout:"+u.pathname.split("/").pop(),parentKey:task.taskKey,dynamic:true,
              request:{host:u.hostname,path:u.pathname,method:"GET",purpose:"discovery-asset",persistBody:false}}));
          }
          const fields = parseTemplate(source,capture.bodyText);
          const keys = task.dataset==="discovery-page" ? embeddedTypes(capture.bodyText) : [];
          const failed = !fields.length && /\/(lazy-v2-(balanceSheet|incomeStatement|cashFlow)_|ValuationMeasuresToolbar\.)/.test(source);
          if (fields.length || keys.length || failed) template={source,fields,keys,failed};
        }
        const candidates = discoverCandidatesFromText(capture.bodyText, {
          symbol: discoverySymbol,
          region: inferredRegion,
          source: task.taskKey,
        });
        for (const asset of assets) {
          const u = new URL(asset);
          newTasks.push(makeTask({
            dataset: "discovery-asset",
            scopeKey: task.scopeKey,
            variant: `script:${createHash("sha256").update(asset).digest("hex").slice(0, 12)}`,
            parentKey: task.taskKey,
            dynamic: true,
            request: {
              host: u.hostname,
              method: "GET",
              path: u.pathname,
              query: Object.fromEntries([...u.searchParams].filter(([k]) => !/crumb|cookie|token|auth|session|secret|password|csrf/i.test(k))),
              purpose: "discovery-asset",
              persistBody: false,
            },
          }));
        }
        if (discover) {
          for (const candidate of candidates) {
            // Long embedded type lists are already handled by the registry. Never replay page cookies or padding.
            if (candidate.path.startsWith("/ws/fundamentals-timeseries/") && candidate.query.type &&
                candidate.query.type.split(",").every(k=>template?.keys.includes(k))) continue;
            if (task.scopeKey==="templates:shared") continue;
            const candidateTask = taskFromCandidate(candidate, task.scopeKey, task.taskKey);
            if (candidateTask) newTasks.push(candidateTask);
          }
        }
      }
      const stripped: Capture = {
        ...capture,
        bodyText: "",
        leaves: [],
        byteLength: capture.byteLength,
        digest: capture.digest,
      };
      if (!await commit({
        attemptIds,
        runId, task, capture: stripped, status: discoveryStatus,
        terminal: discoveryStatus === "complete" ? "discovery-source" : "discovery-source-failed",
        issue: discoveryStatus === "complete" ? null : (capture.error ?? `HTTP ${capture.status}`),
        attemptCount: 0, accountBytes: false, lease,
        children: applyScopeFilters(newTasks, manifest), template,
      })) break;
      continue;
    }

    const captureStatus: number = capture.status;
    const data = captureStatus < 200 || captureStatus >= 300 ? null :
      task.dataset === "screener" ? decodeScreenJson(capture.bodyText) : readJson(capture.bodyText);
    const apiError = captureStatus === 200 ? errorFromBody(data) : null;
    let status: TaskStatus;
    let terminal: string;
    let issue: string | null = null;
    if (captureStatus >= 200 && captureStatus < 300 && apiError) {
      status = apiError.code === "Unauthorized" ? "restricted" : "limited";
      terminal = "api-error";
      issue = `${apiError.code ?? "error"}: ${apiError.description ?? ""}`.trim();
    } else if (captureStatus >= 200 && captureStatus < 300) {
      status = "complete";
      terminal = capture.leaves.length ? "complete" : "empty";
    } else if (captureStatus === 401 || captureStatus === 403 || captureStatus === 451) {
      status = "restricted";
      terminal = "auth-or-access";
      issue = capture.error ?? `HTTP ${capture.status}`;
    } else if ([400, 404, 405, 410, 422].includes(captureStatus)) {
      status = "limited";
      terminal = "unsupported-or-boundary";
      issue = capture.error ?? `HTTP ${capture.status}`;
    } else {
      status = "failed";
      terminal = "transport-failure";
      issue = capture.error ?? `HTTP ${capture.status}`;
    }

    const children: YahooTask[] = [];
    const seriesPage=(task.dataset==="series" || task.dataset==="statements") ? readSeriesPage(task,capture) : undefined;
    if (task.dataset==="series" && seriesPage) {
      children.push(...retryOmissions(task,capture,seriesPage));
      if (children.length) {
        status="complete"; terminal="split-into-children"; issue=null;
      } else if (status==="complete" && seriesPage.history && !seriesPage.hasError && !seriesPage.missing.length && !seriesPage.observations.length) {
        terminal="history-empty";
      } else if (status==="complete" && !seriesPage.observations.length && (!seriesPage.history || seriesPage.hasError || seriesPage.missing.length)) {
        status="limited";
        terminal=seriesPage.hasError ? "invalid-series" : seriesPage.missing.length ? "omitted" : "metadata-only";
        issue="no finite in-window series observations";
      }
    } else if (task.dataset === "statements" && seriesPage) {
      if (status === "complete" || [404,422].includes(capture.status)) {
        const check = financialPage(task, seriesPage, data?.timeseries?.result?.length === 0);
        children.push(...check.children);
        if (check.missingCore) {
          status = "failed";
          terminal = "missing-key";
          issue = "no response for core series " + check.missing.join(",");
        } else if (check.children.length) {
          status = "complete";
          terminal = "split-into-children";
          issue = null;
        } else if (status === "complete" && check.empty) {
          status = "limited";
          terminal = "metadata-only";
          issue = "no finite observations";
        }
      }
    } else if (status === "complete") {
      const market = manifest.universe?.[0];
      const reason = businessError(task, capture, data) ?? (task.dataset === "quote" && market
        ? universeQuoteError(db, runId, market, refresh?.versions[market], capture, data) : null);
      if (reason && typeof reason === "object") {
        status = "limited";
        terminal = "partial-chart";
        issue = reason.issue;
      } else if (reason) {
        status = reason === "no in-window bars" || task.dataset === "dynamic" ? "limited" : "failed";
        terminal = "invalid-business-data";
        issue = reason;
      }
    } else {
      const narrowed = recheck ? null : narrowerChart(task,capture,now());
      if (narrowed) {
        children.push(narrowed);
        status = "complete";
        terminal = "retry-retained-window";
        issue = null;
      } else if (captureStatus !== 0 && task.dataset === "options" && task.variant !== "root") {
        status = "failed";
        terminal = "missing-expiry";
      }
    }

    if (status === "complete" && seriesPage?.invalid.size) {
      status = "limited";
      terminal = "invalid-series";
      issue = "invalid series observations: " + [...seriesPage.invalid].join(",");
    }

    if (status === "complete" && task.dataset === "calendar") {
      const duplicate = await yahooDigestAlreadySeen(runId, capture.dataset, capture.scopeKey, capture.digest, task.variant.split(":")[0] + ":");
      if (duplicate) {
        status = "limited";
        terminal = "duplicate-response";
        issue = "upstream returned the same page again";
      }
    }
    let onCommit: (() => void) | undefined;
    if (status === "complete") {
      if (task.dataset === "market" && task.variant === "time") {
        const sessions = marketSessions(inferredRegion.toUpperCase(), data);
        if (!sessions.length && refresh) {
          status = "limited";
          issue = "missing verified market session, close refresh unavailable";
          terminal = "unverified-session";
        } else {
          onCommit = () => recordSessions(db, sessions, now());
        }
      }
      if (task.dataset === "options" && !data.optionChain.result[0].expirationDates.length) {
        status = "limited";
        terminal = "no-expiries";
        issue = "no option expiries listed";
      } else if (light && task.dataset === "options" && !data?.optionChain?.result?.[0]?.options?.length) {
        status = "limited";
        terminal = "missing-expiry";
        issue = "missing near-term option chain";
      }
      const expand = responseChildren.get(task.dataset);
      if (expand && !(light && task.dataset === "options")) children.push(...expand(task, data));
      if (task.dataset === "screener" || task.dataset === "search") {
        const page = task.dataset === "screener"
          ? await screenPage(runId, task, data, capture.digest, capture.fetchedAt)
          : await searchPage(runId, task, data);
        const directory = /^(retry:)?custom:region:/.test(task.variant);
        if (task.dataset === "screener") {
          onCommit = () => {
            if (page.evidence) saveScreenEvidence(db, runId, task.taskKey, page.evidence);
            if (page.proof) freezeMembers(db, runId, page.proof, page.memberRows ?? []);
          };
        }
        if (page.failure) {
          status = "failed";
          terminal = "incomplete-page";
          issue = page.failure;
        } else {
          if (!(light && task.dataset === "search")) children.push(...page.children);
          terminal = page.terminal ?? terminal;
          if (task.dataset === "search" && task.variant === "start:0" && terminal === "empty") {
            status = "limited";
            issue = "empty initial search result";
          }
          if (terminal === "limited") {
            status = "limited";
            issue = page.proof?.gaps.join(", ") || "incomplete screen";
          }
          if (directory && page.seedRows && manifest.depth !== 0) {
            children.push(...universeSeedChildren(task, page.seedRows));
          }
        }
      }
      if (discover) {
        const candidates = discoverCandidatesFromText(capture.bodyText, {
          symbol: discoverySymbol,
          region: inferredRegion,
          source: task.taskKey,
          allowRelative: false,
        });
        for (const candidate of candidates) {
          const candidateTask = taskFromCandidate(candidate, task.scopeKey, task.taskKey);
          if (candidateTask) children.push(candidateTask);
        }
      }
    }

    if (!await commit({
      attemptIds, onCommit,
      runId, task, capture, status, terminal, issue, attemptCount: 0, accountBytes: false, lease,
      children: applyScopeFilters(children, manifest), seriesPage,
    })) break;

  }

  // A background slot can capture statements before the quote. Check each
  // symbol's last current batch only after quotes and split retries settle.
  if (!pausedForBudget && !interrupted) {
    const statements = db.prepare(`SELECT c.scope_key, c.task_key, MAX(r.commit_index)
      FROM yahoo_captures c JOIN yahoo_capture_refs r ON r.run_id=c.run_id AND r.capture_id=c.id
      WHERE c.run_id=? AND c.dataset='statements' AND c.variant NOT LIKE 'history:%'
        AND c.variant NOT LIKE 'single:trailing%'
      GROUP BY c.scope_key HAVING c.http_status<>0`).all(runId);
    for (const row of statements) {
      const gap = await revenueGap(runId, row.scope_key);
      if (!gap) continue;
      const [task] = await listYahooTasks(runId, { taskKey: row.task_key });
      await markYahooTask(runId, task, "failed", "missing-revenue", gap);
    }
  }
  run = await getYahooRun(runId);
  const counts = await getYahooRunCounts(runId);
  let finalStatus: "success" | "partial" | "paused" | "failed";
  if (counts.tasks.failed && (pausedForBudget || interrupted)) finalStatus = "failed";
  else if (pausedForBudget || interrupted) finalStatus = "paused";
  else {
    // Expected restrictions remain in coverage. A transport or integrity
    // failure still prevents success even for an optional probe.
    const unsettled = db.prepare(`SELECT dataset,variant,query_json,status
      FROM yahoo_tasks WHERE run_id=? AND status<>'complete'`).all(runId);
    const blocking = unsettled.some((row: {status: string; dataset: string; variant: string; query_json: string}) =>
      !["restricted", "limited"].includes(row.status) ||
      !isDiagnostic(manifest, row.dataset, row.variant, JSON.parse(row.query_json).type));
    finalStatus = blocking || (!counts.tasks.complete && unsettled.length) ? "partial" : counts.tasks.complete ? "success" : "failed";
  }
  // Persist backoff with the scheduled run even when an explicit resume
  // fails or the remaining tasks pause for budget in this dispatch.
  const retryAtMs = refresh && counts.tasks.failed && hasRetryableYahooFailure(db, runId)
    ? now() + MIN_YAHOO_RETRY_MS : 0;
  await finishYahooRun(runId, finalStatus, null, retryAtMs);
  return reportFor(runId, run.startedAt, counts);
}

async function reportFor(
  runId: string,
  startedAt: string,
  finalCounts?: Awaited<ReturnType<typeof getYahooRunCounts>>,
): Promise<RunReport> {
  const retryAt = await getYahooRunRetryAt(runId);
  const run = await getYahooRun(runId);
  const counts = finalCounts ?? await getYahooRunCounts(runId);
  const issues = await readYahooIssues(runId);
  const series = registrySummary(await sqliteDatabase(),runId);
  if (series.templates.drift) issues.push("template mapping drift: "+series.templates.drift);
  if (series.templates.unparsed) issues.push("unparsed templates: "+series.templates.unparsed);
  if (series.conflicts) issues.push("conflicting observations: "+series.conflicts);
  if (series.capabilities.degraded) issues.push("degraded series: "+series.capabilities.degraded);
  const datasets = await listYahooDatasets(runId);
  const db = await sqliteDatabase();
  const depthQueue = db.prepare(`SELECT layer, SUM(1-expanded) queued, SUM(expanded) expanded
    FROM yahoo_depth_queue WHERE run_id=? GROUP BY layer ORDER BY layer`).all(runId) as NonNullable<RunReport["depthQueue"]>;
  const layers = db.prepare(`SELECT layer, COUNT(*) total, SUM(status='complete') complete,
    SUM(status='pending') pending FROM yahoo_tasks WHERE run_id=? GROUP BY layer ORDER BY layer`)
    .all(runId) as RunReport["layers"];
  const reusedCaptures = Number(db.prepare(`SELECT COUNT(*) n FROM yahoo_work_consumers c
      WHERE c.run_id=? AND NOT EXISTS (SELECT 1 FROM yahoo_budget_attempts a WHERE a.run_id=c.run_id
        AND a.work_key=c.work_key AND a.generation=c.generation)`).get(runId).n);
  const screens = db.prepare(`SELECT * FROM yahoo_member_versions WHERE run_id=? ORDER BY scope_key,created_at,rowid`)
    .all(runId).map((v:any) => ({
      scopeKey: String(v.scope_key), versionId: String(v.id), rawUnique: Number(v.raw_unique),
      total: v.total == null ? null : Number(v.total), matched: Number(v.matched),
      memberComplete: Boolean(v.member_complete), rankComplete: Boolean(v.rank_complete),
      gaps: JSON.parse(v.gaps_json) as string[],
    }));
  let status: RunReport["status"] =
    run.status === "success" || run.status === "partial" || run.status === "paused" || run.status === "failed"
      ? run.status
      : "paused";
  if (status === "partial" && (counts.tasks.failed ?? 0) === 0 && (counts.tasks.pending ?? 0) === 0) {
    status = "limited";
  }
  if (status==="success" && (series.templates.drift || series.templates.unparsed ||
      series.conflicts || series.capabilities.degraded)) status="limited";
  return {
    runId,
    status,
    catalogVersion: run.catalogVersion,
    startedAt,
    finishedAt: run.finishedAt,
    requestsUsed: run.requestsUsed,
    bytesUsed: run.bytesUsed,
    captures: counts.captures,
    leaves: counts.leaves,
    tasks: counts.tasks,
    datasets,
    issues,
    series,
    resumeId: runId,
    reusedCaptures,
    layers,
    ...(screens.length ? { screens } : {}),
    ...(depthQueue.length ? { depthQueue } : {}),
    ...(retryAt ? { retryAt: new Date(retryAt).toISOString() } : {}),
  };
}

export async function resumeYahooFull(runId: string, options: RunYahooOptions = {}): Promise<RunReport> {
  return runYahooFull({ runId }, options);
}

export function catalogForQuery() {
  return describeCatalog(false);
}

export function validateManifest(value: unknown): Manifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("manifest must be an object");
  }
  const input = value as Record<string, unknown>;
  const out: Manifest = {};
  const allowed = new Set([
    "symbols", "regions", "universe", "queries", "screens", "sectors", "industries", "lang", "includeDiscovery",
    "maxRequests", "maxBytes", "streamSeconds", "fullHistory", "strategy", "probeMarkets", "depth", "priority", "datasets", "outputs", "from", "to",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error(`unknown manifest field: ${key}`);
  }
  if (input.strategy !== undefined) {
    if (input.strategy !== "incremental" && input.strategy !== "full" && input.strategy !== "exhaustive")
      throw new Error("invalid manifest.strategy");
    out.strategy = input.strategy;
  }
  const stringArray = (key: string): string[] | undefined => {
    const raw = input[key];
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string" || !v.trim())) {
      throw new Error(`manifest.${key} must be an array of non-empty strings`);
    }
    if (raw.some(hasSensitiveText)) throw new Error("sensitive manifest value");
    return [...new Set(raw.map((v) => v.trim()))];
  };
  const symbols = stringArray("symbols");
  const regions = stringArray("regions");
  const universe = stringArray("universe");
  const queries = stringArray("queries");
  const screens = stringArray("screens");
  if (screens?.some(id => !/^[a-zA-Z0-9_.-]+$/.test(id))) throw new Error("invalid screener ID");
  if (screens) out.screens = screens;
  const sectors = stringArray("sectors");
  const industries = stringArray("industries");
  if (symbols) out.symbols = symbols;
  if (regions) out.regions = regions.map((r) => r.toUpperCase());
  if (universe) out.universe = universe.map((r) => r.toUpperCase());
  if (queries) out.queries = queries;
  if (sectors) out.sectors = sectors.map((s) => s.toLowerCase());
  if (industries) out.industries = industries.map((s) => s.toLowerCase());
  if (input.lang !== undefined) {
    if (typeof input.lang !== "string" || !input.lang.trim()) throw new Error("manifest.lang must be a non-empty string");
    if (hasSensitiveText(input.lang)) throw new Error("sensitive manifest value");
    out.lang = input.lang.trim();
  }
  if (input.includeDiscovery !== undefined) {
    if (typeof input.includeDiscovery !== "boolean") throw new Error("manifest.includeDiscovery must be boolean");
    out.includeDiscovery = input.includeDiscovery;
  }
  if (input.probeMarkets !== undefined) {
    const probeMarkets = stringArray("probeMarkets");
    if (!probeMarkets?.length) throw new Error("manifest.probeMarkets must contain at least one market");
    out.probeMarkets = probeMarkets.map((market) => market.toUpperCase());
  }
  if (input.depth !== undefined) {
    if (typeof input.depth !== "number" || !Number.isInteger(input.depth) || input.depth < 0 || input.depth > 4)
      throw new Error("manifest.depth must be an integer between 0 and 4");
    out.depth = input.depth as Manifest["depth"];
  }
  if (input.priority !== undefined) {
    if (typeof input.priority !== "number" || !Number.isInteger(input.priority))
      throw new Error("manifest.priority must be an integer");
    out.priority = input.priority;
  }
  if (input.datasets !== undefined) {
    const datasets = stringArray("datasets");
    if (!datasets?.length) throw new Error("manifest.datasets must contain at least one dataset");
    out.datasets = datasets;
  }
  if (input.outputs !== undefined) {
    const outputs = stringArray("outputs");
    if (!outputs?.length) throw new Error("manifest.outputs must contain at least one output");
    for (const output of outputs) {
      if (output !== "archive" && output !== "standard" && output !== "analytics")
        throw new Error("manifest.outputs may contain only archive, standard or analytics");
    }
    out.outputs = outputs as Manifest["outputs"];
  }
  for (const key of ["from", "to"] as const) {
    if (input[key] !== undefined) {
      const value = input[key];
      if (typeof value !== "string" || !value.trim()) throw new Error(`manifest.${key} must be a non-empty string`);
      const parsed = Date.parse(value.trim());
      if (Number.isNaN(parsed)) throw new Error(`manifest.${key} is not a valid date`);
      out[key] = value.trim();
    }
  }
  if (out.from && out.to && Date.parse(out.from) > Date.parse(out.to))
    throw new Error("manifest.from is later than manifest.to");
  for (const key of ["maxRequests", "maxBytes", "streamSeconds"] as const) {
    if (input[key] !== undefined) {
      const n = Number(input[key]);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`manifest.${key} must be a positive integer`);
      out[key] = n;
    }
  }
  if ((out.streamSeconds ?? 0) > 3600) throw new Error("streamSeconds exceeds the 3600-second capture window");
  if (out.depth === 4 && !out.streamSeconds) throw new Error("depth 4 requires a bounded streamSeconds subscription window");
  if (input.fullHistory !== undefined) {
    if (typeof input.fullHistory !== "boolean") throw new Error("manifest.fullHistory must be boolean");
    out.fullHistory = input.fullHistory;
  }
  if (!out.symbols?.length && !out.regions?.length && !out.universe?.length && !out.screens?.length && !out.queries?.length && !out.sectors?.length && !out.industries?.length && !out.probeMarkets?.length) {
    throw new Error("manifest must contain at least one of symbols, regions, universe, queries, screens, sectors or industries");
  }
  return out;
}
