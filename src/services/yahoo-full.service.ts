import { sqliteDatabase } from "../storage/sqlite.js";
import { currentCatalog, keysDue, pinnedKeys, registrySummary, type TemplateEvidence } from "../storage/yahoo-registry.js";
import { parseTemplate, templateLinks, embeddedTypes } from "../providers/yahoo-template-parser.js";
import { readSeriesPage, retryOmissions } from "./yahoo-backfill.js";
import { businessError, financialPage, narrowerChart, revenueGap } from "./yahoo-validation.js";
import { screenPage, searchPage } from "./yahoo-pages.js";
import { createHash } from "node:crypto";
import {
  CATALOG_VERSION,
  buildCatalogTasks,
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
import { YahooCaptureTransport, flattenResponseText, hasSensitiveText, isReadableAsset } from "../providers/yahoo-transport.js";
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
  listYahooTasks,
  listYahooDatasets,
  markYahooTask,
  readYahooIssues,
  recoverYahooQueue,
  saveYahooCapture,
  yahooDigestAlreadySeen,
  updateYahooRunLimits,
} from "../storage/yahoo-full.js";
import { extend as extendAttempt, reserve as reserveAttempt, settleAttempt } from "../storage/yahoo-budget.js";
import { claim, publish, release } from "../storage/yahoo-work.js";
import { freezeMembers } from "../storage/yahoo-members.js";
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

export interface RunYahooOptions {
  transport?: YahooCaptureTransport;
  onCreated?: (id: string) => Promise<void>;
  signal?: AbortSignal;
  now?: () => number;
  timeBudgetMs?: number;
  persistDynamicDiscovery?: boolean;
  maxRequests?: number | null;
  maxBytes?: number | null;
  streamCapture?: typeof captureYahooStreamWindow;
  snapshotKey?: string;
}

export function planYahooFull(manifest: Manifest, nowMs = Date.now()) {
  const tasks = buildCatalogTasks(manifest, nowMs);
  const byDataset: Record<string, number> = {};
  for (const task of tasks) byDataset[task.dataset] = (byDataset[task.dataset] ?? 0) + 1;
  const knownRequests = tasks.length;
  const uniqueRequests = new Set(tasks.map((task) => stableRequestKey(task.request))).size;
  const diagnostic = tasks.filter((task) => task.dataset === "probe" || task.dynamic).length;
  const required = tasks.filter((task) => task.dataset !== "probe" && !task.dynamic).length;
  return {
    catalogVersion: CATALOG_VERSION,
    manifest,
    knownRequests,
    uniqueRequests,
    duplicateRequests: knownRequests - uniqueRequests,
    required,
    diagnostic,
    byDataset,
    dynamicRequests: manifest.includeDiscovery === false ? 0 : "unknown until discovery",
    estimation: {
      basis: "built-in catalog after frozen scope, dataset and time-window filters",
      knownRequests,
      dynamicUpperBound: manifest.includeDiscovery === false ? 0 : null,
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

function jsonOf(capture: Capture): any | null {
  if (!capture.bodyText) return null;
  try {
    return JSON.parse(capture.bodyText);
  } catch {
    return null;
  }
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

function optionExpiryChildren(task: YahooTask, capture: Capture): YahooTask[] {
  const data = jsonOf(capture);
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

function calendarChildren(task: YahooTask, capture: Capture): YahooTask[] {
  const data = jsonOf(capture);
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
    if (seen.has(variant)) continue;
    seen.add(variant);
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
        query: market ? { region: market } : {},
        purpose: "business",
      },
    }));
  }
  return out;
}

function taxonomyChildren(task: YahooTask, capture: Capture): YahooTask[] {
  if (!task.request.path.startsWith("/v1/finance/sectors/")) return [];
  const data = jsonOf(capture);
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

function errorFromBody(capture: Capture): { code?: string; description?: string } | null {
  const data = jsonOf(capture);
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

export async function runYahooFull(
  input: Manifest | { runId: string },
  options: RunYahooOptions = {}
): Promise<RunReport> {
  const now = options.now ?? Date.now;
  const deadline = options.timeBudgetMs == null ? undefined : AbortSignal.timeout(options.timeBudgetMs);
  const signal = deadline && options.signal ? AbortSignal.any([deadline, options.signal]) : deadline ?? options.signal;
  let runId: string;
  if ("runId" in input) {
    runId = input.runId;
  } else {
    const manifest = validateManifest(input);
    const db = await sqliteDatabase();
    const fields = currentCatalog(db,manifest.strategy);
    const start = now();
    const keys = [...fields.keys()];
    const plannedSeries = new Map<string, string[]>();
    for (const symbol of manifest.symbols ?? []) {
      plannedSeries.set(symbol, manifest.strategy === "incremental"
        ? keysDue(db, symbol.toUpperCase(), keys, start) : keys);
    }
    const tasks = buildCatalogTasks(manifest, start, symbol => plannedSeries.get(symbol)!);
    if (!tasks.length) throw new Error("manifest produced no Yahoo tasks");
    runId = (await createYahooRun({
      manifest, catalogVersion: CATALOG_VERSION, tasks, fields, plannedSeries,
      now: new Date(start).toISOString(),
      workSnapshot: options.snapshotKey,
    })).id;
  }
  const owner = await acquireYahooRun(runId);
  try {
    if (!("runId" in input)) await options.onCreated?.(runId);
    return await executeRun(runId, owner, { ...options, signal }, now);
  } finally {
    await releaseYahooRun(runId, owner);
  }
}

async function executeRun(runId: string, owner: string, options: RunYahooOptions, now: () => number): Promise<RunReport> {
  let run = await getYahooRun(runId);
  if (run.catalogVersion !== CATALOG_VERSION) throw new Error("Yahoo catalog version changed. Start a new capture.");
  const pendingWork = await recoverYahooQueue(runId);
  if (!pendingWork && ["success", "partial", "failed"].includes(run.status)) return reportFor(runId, run.startedAt);
  if (options.maxRequests !== undefined || options.maxBytes !== undefined) {
    await updateYahooRunLimits(runId, { maxRequests: options.maxRequests, maxBytes: options.maxBytes });
    run = await getYahooRun(runId);
  }
  const retryAt = await getYahooRetryAt(runId);
  if (retryAt > now()) return reportFor(runId, run.startedAt);
  if (retryAt) await setYahooRetryAt(runId, 0);
  const manifest = run.manifest;
  const transport = options.transport ?? new YahooCaptureTransport({ now });
  transport.signal = options.signal;
  const db = await sqliteDatabase();
  async function fits(task: YahooTask, capture: Capture, attempts: string[] = []) {
    if (run.maxBytes != null && run.bytesUsed + capture.byteLength > run.maxBytes) {
      await markYahooTask(runId, task, "pending", "byte-budget",
        `increase maxBytes to at least ${run.bytesUsed + capture.byteLength} and resume`);
      return false;
    }
    const attempt = attempts.at(-1);
    if (attempt && !extendAttempt(db, attempt, capture.byteLength)) {
      await markYahooTask(runId, task, "pending", "byte-budget",
        "global, market or daily byte budget exhausted; resume after increasing the limit");
      return false;
    }
    return true;
  }
  let interrupted = false;
  let pausedForBudget = false;
  const discover = manifest.includeDiscovery !== false && options.persistDynamicDiscovery !== false;

  while (true) {
    if (options.signal?.aborted) { interrupted = true; break; }
    run = await getYahooRun(runId);
    if (run.maxRequests != null && run.requestsUsed >= run.maxRequests) {
      pausedForBudget = (await countPendingYahooTasks(runId)) > 0;
      if (pausedForBudget) break;
    }
    if (run.maxBytes != null && run.bytesUsed >= run.maxBytes) {
      pausedForBudget = (await countPendingYahooTasks(runId)) > 0;
      if (pausedForBudget) break;
    }
    const pending = await listYahooTasks(runId, { statuses: ["pending"], limit: 1, runnableAt: now() });
    if (!pending.length) {
      pausedForBudget = (await countPendingYahooTasks(runId)) > 0;
      break;
    }
    const task = pending[0];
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
      const db = await sqliteDatabase();
      const pinned = pinnedKeys(db, runId);
      const start = Date.parse(run.startedAt);
      const keys = manifest.strategy === "incremental" ? keysDue(db, symbol.toUpperCase(), pinned, start) : pinned;
      const expanded = buildCatalogTasks({
        symbols: [symbol], lang: manifest.lang, streamSeconds: manifest.streamSeconds,
        strategy: manifest.strategy, includeDiscovery: discover,
      }, start, () => keys, seedMarket || undefined);
      await addYahooTasks(runId, expanded, { symbol, keys });
      await markYahooTask(runId, task, "complete", "expanded", null);
      continue;
    }
    if (task.dataset === "stream") {
      const lease = claim(db, runId, task, now());
      if (!lease) {
        await markYahooTask(runId, task, "pending", "shared-work-in-progress", "another run is capturing the same request");
        pausedForBudget = true;
        break;
      }
      const streamAttempt = reserveAttempt(db, lease, task.request.host, now(), 0, task.taskKey);
      const symbol = rootSymbolFromTask(task) ?? manifest.symbols?.[0] ?? "";
      const seconds = Number(/:remaining:(\d+)$/.exec(task.variant)?.[1] ?? manifest.streamSeconds ?? 60);
      const window = await (options.streamCapture ?? captureYahooStreamWindow)(symbol, { seconds, signal: options.signal });
      const capture = await streamCaptureRecord(symbol, window, task.taskKey, task.scopeKey, task.variant);
      if (!await fits(task,capture,[streamAttempt])) {
        settleAttempt(db, streamAttempt, 0, capture.byteLength);
        release(db, lease, now());
        pausedForBudget = true;
        break;
      }
      settleAttempt(db, streamAttempt, capture.byteLength, capture.byteLength);
      // An MCP slice may end inside a longer requested stream. Preserve actual frames
      // and the gap, and schedule the remaining duration without inventing continuity.
      const elapsed = Math.max(0, Math.floor((Date.parse(window.finishedAt) - Date.parse(window.startedAt)) / 1000));
      const remaining = seconds - elapsed;
      const continuation = window.closeReason === "aborted" && remaining > 0
        ? makeTask({ ...task, parentKey: task.taskKey, variant: `slice:${capture.id}:remaining:${remaining}` })
        : null;
      const status: TaskStatus = capture.status === 200 ? "complete" : window.connected || continuation ? "limited" : "failed";
      const terminal = status === "complete" ? "stream-complete" : window.connected ? "stream-no-business-message-or-gap" : "stream-connect-failed";
      publish(db, lease, capture, continuation ? [continuation] : [], now());
      await saveYahooCapture({
        runId, task, capture, status, terminal,
        issue: status === "complete" ? null : (window.errors[0] ?? (window.gaps[0]?.reason ?? "no pricing messages received")),
        attemptCount: 0, accountBytes: false, lease, children: continuation ? [continuation] : [],
      });
      continue;
    }
    const lease = claim(db, runId, task, now());
    if (!lease) {
      await markYahooTask(runId, task, "pending", "shared-work-in-progress", "another run is capturing the same request");
      pausedForBudget = true;
      break;
    }
    const attemptIds: string[] = [];
    const cached = lease.reuse;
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
      transport.beforeRequest = () => {
        attemptIds.push(reserveAttempt(db, lease, task.request.host, now(), 0, task.taskKey));
      };
      try {
        capture = await transport.capture(task);
        if (!attemptIds.length) attemptIds.push(reserveAttempt(db, lease, task.request.host, now(), 0, task.taskKey));
      } catch (err: any) {
        const rateLimited = Number.isFinite(err?.retryAfterMs);
        if (rateLimited) await setYahooHostRetryAt(task.request.host, now() + Math.ceil(err.retryAfterMs));
        if (err?.message === "YAHOO_REQUEST_BUDGET_EXHAUSTED" || err?.message === "YAHOO_BYTE_BUDGET_EXHAUSTED" || options.signal?.aborted || rateLimited) {
          const reason = options.signal?.aborted ? "interrupted" : rateLimited ? "rate-limited" : "request-budget";
          release(db, lease, now());
          await markYahooTask(runId,task,"pending",reason,reason);
          if (rateLimited && !options.signal?.aborted) continue;
          pausedForBudget = true;
          break;
        }
        release(db, lease, now());
        await markYahooTask(runId, task, "failed", "transport-rejected", String(err?.message ?? err));
        continue;
      }
      if (!await fits(task,capture,attemptIds)) {
        for (const attemptId of attemptIds) settleAttempt(db, attemptId, 0, 0);
        release(db, lease, now());
        pausedForBudget = true;
        break;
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
      publish(db, lease, stripped, newTasks, now());
      for (let index = 0; index < attemptIds.length; index++) {
        settleAttempt(db, attemptIds[index], index === attemptIds.length - 1 ? capture.byteLength : 0, capture.byteLength);
      }
      await saveYahooCapture({
        runId, task, capture: stripped, status: discoveryStatus,
        terminal: discoveryStatus === "complete" ? "discovery-source" : "discovery-source-failed",
        issue: discoveryStatus === "complete" ? null : (capture.error ?? `HTTP ${capture.status}`),
        attemptCount: 0, accountBytes: false, lease,
        children: newTasks, template,
      });
      continue;
    }

    const captureStatus: number = capture.status;
    const apiError = captureStatus === 200 ? errorFromBody(capture) : null;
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
        const check = financialPage(task, seriesPage);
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
      const gap = await revenueGap(runId, task, seriesPage, children.length > 0);
      if (gap) {
        status = "failed";
        terminal = "missing-revenue";
        issue = gap;
      }
    } else if (status === "complete") {
      const reason = businessError(task,capture);
      if (reason) {
        status = reason === "no in-window bars" || task.dataset === "dynamic" ? "limited" : "failed";
        terminal = "invalid-business-data";
        issue = reason;
      }
    } else {
      const narrowed = narrowerChart(task,capture,now());
      if (narrowed) {
        children.push(narrowed);
        status = "complete";
        terminal = "retry-retained-window";
        issue = null;
      } else if (task.dataset === "options" && task.variant !== "root") {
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
      const duplicate = await yahooDigestAlreadySeen(runId, capture.dataset, capture.scopeKey, capture.digest);
      if (duplicate) {
        status = "limited";
        terminal = "duplicate-response";
        issue = "upstream returned the same page again";
      }
    }
    if (status === "complete") {
      if (task.dataset === "options" && task.variant === "root") children.push(...optionExpiryChildren(task, capture));
      if (task.dataset === "screener" || task.dataset === "search") {
        const page = task.dataset === "screener"
          ? await screenPage(runId, task, jsonOf(capture), capture.digest)
          : await searchPage(runId, task, jsonOf(capture));
        if (page.failure) {
          status = "failed";
          terminal = "incomplete-page";
          issue = page.failure;
        } else {
          children.push(...page.children);
          terminal = page.terminal ?? terminal;
          if (task.dataset === "search" && task.variant === "start:0" && terminal === "empty") {
            status = "limited";
            issue = "empty initial search result";
          }
          if (page.members) {
            const members = [...new Set(page.members.map((symbol) => symbol.trim()).filter(Boolean))];
            const market = (/^universe:([^:]+)/.exec(task.scopeKey)?.[1] ?? inferredRegion).toUpperCase();
            const frozenRows = members.map((symbol) => ({
              id: `${market}:${symbol}`,
              symbol,
              market,
              exchange: "",
              asset: "EQUITY",
              firstSeen: now(),
              validUntil: null,
            }));
            freezeMembers(
              db,
              runId,
              { round: 1, rawUnique: members.length, total: members.length, matched: members.length, memberComplete: true, rankComplete: false, gaps: [] },
              frozenRows
            );
            if (manifest.depth !== 0) children.push(...universeSeedChildren(task, frozenRows));
          }
        }
      }
      if (task.dataset === "calendar") children.push(...calendarChildren(task, capture));
      if (task.dataset === "taxonomy") children.push(...taxonomyChildren(task, capture));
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

    publish(db, lease, capture, children, now());
    if (!cached) {
      for (let index = 0; index < attemptIds.length; index++) {
        settleAttempt(db, attemptIds[index], index === attemptIds.length - 1 ? capture.byteLength : 0, capture.byteLength);
      }
    }
    await saveYahooCapture({
      runId, task, capture, status, terminal, issue, attemptCount: 0, accountBytes: false, lease, children, seriesPage,
    });

  }

  run = await getYahooRun(runId);
  const counts = await getYahooRunCounts(runId);
  let finalStatus: "success" | "partial" | "paused" | "failed";
  if (pausedForBudget || interrupted) finalStatus = "paused";
  else {
    const nonComplete = Object.entries(counts.tasks)
      .filter(([state]) => state !== "complete")
      .reduce((n, [, c]) => n + c, 0);
    if (nonComplete === 0) finalStatus = counts.tasks.complete ? "success" : "failed";
    else finalStatus = "partial";
  }
  await finishYahooRun(runId, finalStatus);
  return reportFor(runId, run.startedAt);
}

async function reportFor(
  runId: string,
  startedAt: string
): Promise<RunReport> {
  const retryAt = await getYahooRunRetryAt(runId);
  const run = await getYahooRun(runId);
  const counts = await getYahooRunCounts(runId);
  const issues = await readYahooIssues(runId);
  const series = registrySummary(await sqliteDatabase(),runId);
  if (series.templates.drift) issues.push("template mapping drift: "+series.templates.drift);
  if (series.templates.unparsed) issues.push("unparsed templates: "+series.templates.unparsed);
  if (series.conflicts) issues.push("conflicting observations: "+series.conflicts);
  if (series.capabilities.degraded) issues.push("degraded series: "+series.capabilities.degraded);
  const datasets = await listYahooDatasets(runId);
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
