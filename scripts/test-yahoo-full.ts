import { Response } from "undici";
import assert from "node:assert/strict";
import {
  CATALOG_VERSION,
  CATALOG_FLOOR_COUNTS,
  YAHOO_CHART_INTERVALS,
  buildCatalogTasks,
  describeCatalog,
} from "../src/providers/yahoo-catalog.js";
import {
  YAHOO_ALL_FINANCIAL_KEYS,
  YAHOO_EXTRA_PROBE_KEYS,
  YAHOO_SERIES_SPECS,
  YAHOO_SUMMARY_ALL_MODULES,
} from "../src/providers/yahoo-financial-catalog.js";
import { stableRequestKey, validateJsonPointer } from "../src/providers/yahoo-contracts.js";

for (const period of ["12M", "3M", "TTM"]) {
  assert.equal(YAHOO_SERIES_SPECS.find(s => s.key === "EQT07_" + period)?.field, "TotalRevenue");
  assert.equal(YAHOO_SERIES_SPECS.find(s => s.key === "EQ2CG_" + period)?.field, "TotalRevenueAsReportedSupplemental");
}
assert.equal(YAHOO_SERIES_SPECS.length, 997);
assert.equal(YAHOO_EXTRA_PROBE_KEYS.length, 149);
assert.equal(YAHOO_ALL_FINANCIAL_KEYS.length, 1146);
assert.equal(YAHOO_SUMMARY_ALL_MODULES.length, 45);
assert.equal(YAHOO_CHART_INTERVALS.length, 13);
assert.deepEqual(CATALOG_FLOOR_COUNTS, {
  coreFinancialSeries: 997,
  extraProbeKeys: 149,
  allFinancialKeys: 1146,
  summaryModules: 45,
  chartIntervals: 13,
});
assert.equal(new Set(YAHOO_ALL_FINANCIAL_KEYS).size, 1146);

const now = Date.UTC(2026, 11, 23, 0, 0, 0);
const tasks = buildCatalogTasks({ symbols: ["AAPL"], regions: ["US"], includeDiscovery: true }, now);
const keys = tasks.map((t) => t.taskKey);
assert.equal(new Set(keys).size, keys.length, "task keys must be unique");
const datasets = new Set(tasks.map((t) => t.dataset));
for (const required of [
  "quote", "summary", "statements", "chart", "options", "search", "lookup", "peers",
  "insights", "market", "taxonomy", "screener", "calendar", "extensions", "discovery-page",
]) assert.ok(datasets.has(required), `missing dataset ${required}`);

const financial = tasks.filter((t) => t.dataset === "statements");
assert.ok(financial.length >= 21);
const allKeys = new Set<string>();
for (const task of financial) {
  const raw = String(task.request.query?.type ?? "");
  const batch = raw.split(",");
  assert.ok(batch.length <= 55, "financial batch exceeds 55 keys");
  const url = new URL(`https://${task.request.host}${task.request.path}`);
  for (const [k, v] of Object.entries(task.request.query ?? {})) url.searchParams.set(k, String(v));
  assert.ok(Buffer.byteLength(url.toString()) <= 6000, "financial URL exceeds 6000 bytes");
  for (const key of batch) {
    assert.equal(allKeys.has(key), false, `duplicate series key ${key}`);
    allKeys.add(key);
  }
}
assert.equal(allKeys.size, 1146);
for (const period of ["12M", "3M", "TTM"]) {
  assert.ok(allKeys.has("EQT07_" + period) && allKeys.has("EQ2CG_" + period));
}

const chartVariants = new Set(tasks.filter((t) => t.dataset === "chart").map((t) => t.variant));
for (const interval of YAHOO_CHART_INTERVALS) {
  assert.ok([...chartVariants].some((v) => v.startsWith(`${interval}:regular:`)), `missing regular ${interval}`);
  if (!["1d", "5d", "1wk", "1mo", "3mo"].includes(interval)) {
    assert.ok([...chartVariants].some((v) => v.startsWith(`${interval}:extended:`)), `missing extended ${interval}`);
  }
}
assert.equal(tasks.filter((t) => t.dataset === "lookup").length, 7);
const universeTasks = buildCatalogTasks({ universe: ["US"], includeDiscovery: false }, now);
assert.ok(universeTasks.some((t) => t.dataset === "screener" && t.scopeKey === "universe:US"));
assert.ok(tasks.some((t) => t.dataset === "calendar" && t.request.method === "POST"));
assert.ok(tasks.some((t) => t.dataset === "screener" && t.request.method === "POST"));
assert.ok(tasks.filter((t) => t.request.method === "POST").length <= 2 * 2, "only read-only query POSTs allowed");
assert.ok(tasks.every((t) => t.request.host.endsWith("yahoo.com") || t.request.host === "s.yimg.com"));
assert.equal(stableRequestKey(tasks[0].request), stableRequestKey(tasks[0].request));
assert.notEqual(stableRequestKey(tasks[0].request), stableRequestKey(tasks[1].request));

assert.throws(() => validateJsonPointer("/__proto__/x"), /unsafe/);
assert.doesNotThrow(() => validateJsonPointer("/quoteSummary/result/0/price/regularMarketPrice/raw"));
const described = describeCatalog();
assert.equal(described.version, CATALOG_VERSION);
assert.ok(described.entries.length >= 14);

console.log("yahoo full catalog tests: all checks passed");

// ── T2: exact JSON, redaction and transport safety ───────────────────────────
import { makeTask } from "../src/providers/yahoo-contracts.js";
import {
  flattenJsonNode,
  flattenResponseText,
  parseJsonExact,
  redactJsonNode,
  serializeJsonExact,
  YahooCaptureTransport,
} from "../src/providers/yahoo-transport.js";

const exactText = '{"big":9007199254740993,"decimal":0.10000000000000000555,"empty":[],"obj":{},"nil":null,"ok":true,"secret":{"crumb":"SECRET_CRUMB"},"future":{"nested":[{"x":"y"}]}}';
const exact = parseJsonExact(exactText);
const redactedPaths: string[] = [];
const safeNode = redactJsonNode(exact, "", redactedPaths);
const safeText = serializeJsonExact(safeNode);
assert.match(safeText, /9007199254740993/);
assert.match(safeText, /0\.10000000000000000555/);
assert.equal(safeText.includes("SECRET_CRUMB"), false);
assert.deepEqual(redactedPaths, ["/secret"]);
const leaves = flattenJsonNode(safeNode);
assert.ok(leaves.some((l) => l.pointer === "/empty" && l.type === "array"));
assert.ok(leaves.some((l) => l.pointer === "/obj" && l.type === "object"));
assert.ok(leaves.some((l) => l.pointer === "/nil" && l.type === "null"));
assert.ok(leaves.some((l) => l.pointer === "/future/nested/0/x" && l.text === "y"));
assert.equal(flattenResponseText('a,b\n1,2\n', 'text/csv').leaves[0].type, "string");

function response(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "application/json", ...headers } });
}
let fetches: string[] = [];
let calls = 0;
let retrySeen = 0;
const fakeFetch: any = async (url: string) => {
  fetches.push(url);
  calls++;
  if (url === "https://fc.yahoo.com/") return response("", 200, { "set-cookie": "A=1; Path=/", "content-type": "text/plain" });
  if (url.includes("/v1/test/getcrumb")) return response("SECRET_CRUMB", 200, { "content-type": "text/plain" });
  if (url.includes("/retry/")) {
    retrySeen++;
    return retrySeen === 1 ? response("slow down", 429, { "retry-after": "0" }) : response('{"ok":true}', 200);
  }
  if (url.includes("/v7/finance/quote")) {
    if (calls < 5) return response("expired", 401);
    return response('{"quoteResponse":{"result":[{"symbol":"AAPL","price":9007199254740993}]}}', 200);
  }
  if (url.includes("/redirect/")) return response("", 302, { location: "https://evil.example/steal" });
  return response('{}', 200);
};
const transport = new YahooCaptureTransport({
  fetcher: fakeFetch,
  now: () => 1_800_000_000_000,
  sleep: async () => {},
  maxRetries: 2,
});
const quoteTask = makeTask({
  dataset: "quote",
  scopeKey: "symbol:AAPL",
  variant: "quote",
  request: { host: "query1.finance.yahoo.com", method: "GET", path: "/v7/finance/quote", query: { symbols: "AAPL" } },
});
const captured = await transport.capture(quoteTask);
assert.equal(captured.status, 200);
assert.match(captured.bodyText, /9007199254740993/);
assert.equal(captured.query.crumb, "[REDACTED]");
assert.equal(fetches.some((u) => u.includes("SECRET_CRUMB")), true);
assert.equal(fetches.filter((u) => u.includes("/v7/finance/quote")).length, 2);

const retryTask = makeTask({
  dataset: "extensions", scopeKey: "symbol:AAPL", variant: "retry",
  request: { host: "query1.finance.yahoo.com", method: "GET", path: "/v1/finance/retry/", query: {} },
});
await assert.rejects(transport.capture(retryTask), { retryAfterMs: 0 });
const retried = await transport.capture(retryTask);
assert.equal(retried.status, 200);
assert.equal(retrySeen, 2);

const badPost = makeTask({
  dataset: "extensions", scopeKey: "symbol:AAPL", variant: "write",
  request: { host: "query1.finance.yahoo.com", method: "POST", path: "/v1/finance/account", body: {} },
});
await assert.rejects(() => transport.capture(badPost), /not allowlisted as read-only/);

const badHost = makeTask({
  dataset: "extensions", scopeKey: "symbol:AAPL", variant: "evil",
  request: { host: "evil.example", method: "GET", path: "/" },
});
await assert.rejects(() => transport.capture(badHost), /not allowlisted/);

const redirectTask = makeTask({
  dataset: "extensions", scopeKey: "symbol:AAPL", variant: "redirect",
  request: { host: "query1.finance.yahoo.com", method: "GET", path: "/v1/finance/redirect/" },
});
await assert.rejects(() => transport.capture(redirectTask), /disallowed host/);

console.log("yahoo full transport tests: all checks passed");

// ── T3: persistent run, captures, leaves, payload and coverage ───────────────
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend } from "../src/storage/sqlite.js";

const tempDir = mkdtempSync(resolve(tmpdir(), "yahoo-full-test-"));
const dbPath = resolve(tempDir, "full.db");
{
  const conn = openDatabase(dbPath);
  applySqliteMigrations(conn);
  conn.close();
}
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
const storage = await import("../src/storage/yahoo-full.js");
const runTask = makeTask({
  dataset: "quote", scopeKey: "symbol:AAPL", variant: "quote",
  request: { host: "query1.finance.yahoo.com", method: "GET", path: "/v7/finance/quote", query: { symbols: "AAPL" } },
});
const created = await storage.createYahooRun({ manifest: { symbols: ["AAPL"] }, catalogVersion: "test", tasks: [runTask] });
assert.equal(created.requestsUsed, 0);
const persistedCapture = { ...captured, id: "capture-1", leaves: [
  { pointer: "/quoteResponse/result/0/price", type: "number" as const, text: "9007199254740993" },
  { pointer: "/quoteResponse/result/0/empty", type: "array" as const, text: null },
] };
await storage.saveYahooCapture({
  runId: created.id,
  task: runTask,
  capture: persistedCapture,
  status: "complete",
  terminal: "complete",
  attemptCount: 2,
});
const coverage = await storage.readYahooCoverage({ runId: created.id, dataset: "quote" });
assert.equal(coverage.length, 1);
assert.equal(coverage[0].status, "complete");
assert.equal(coverage[0].requestCount, 2);
assert.equal(coverage[0].leafCount, 2);
const page1 = await storage.queryYahooLeaves({ runId: created.id, dataset: "quote", limit: 1 });
assert.equal(page1.rows.length, 1);
assert.ok(page1.nextCursor);
const page2 = await storage.queryYahooLeaves({ runId: created.id, dataset: "quote", limit: 1, cursor: page1.nextCursor! });
assert.equal(page2.rows.length, 1);
assert.notEqual(page1.rows[0].pointer, page2.rows[0].pointer);
const payload = await storage.readYahooPayload({ runId: created.id, captureId: "capture-1", maxBytes: 5 });
assert.ok(payload?.chunkBase64);
assert.equal(payload?.totalBytes, Buffer.byteLength(persistedCapture.bodyText));
assert.ok(payload?.nextOffset != null);
await storage.finishYahooRun(created.id, "success");
assert.equal((await storage.getYahooRun(created.id)).status, "success");
closeStorageBackend();
rmSync(tempDir, { recursive: true, force: true });
console.log("yahoo full storage tests: all checks passed");

// ── T4: catalog runner, pagination, option expiries, discovery and resume ────
import {
  discoverCandidatesFromText,
  extractDiscoveryAssetUrls,
  planYahooFull,
  resumeYahooFull,
  runYahooFull,
} from "../src/services/yahoo-full.service.js";

const discoveryText = 'fetch("https://query1.finance.yahoo.com/v1/finance/new-public?symbol=AAPL"); fetch("/v1/finance/account/delete"); fetch("https://evil.example/v1/finance/x")';
const discovered = discoverCandidatesFromText(discoveryText, { symbol: "AAPL", source: "unit" });
assert.equal(discovered.length, 1);
assert.equal(discovered[0].path, "/v1/finance/new-public");
assert.equal(discovered[0].query.symbol, "AAPL");
const assets = extractDiscoveryAssetUrls('<script src="/app.js"></script><script src="https://evil.example/x.js"></script>', "https://finance.yahoo.com/quote/AAPL/");
assert.deepEqual(assets, ["https://finance.yahoo.com/app.js"]);
const dry = planYahooFull({ symbols: ["AAPL"], regions: ["US"], includeDiscovery: true }, Date.UTC(2026, 11, 23));
assert.equal(dry.knownRequests, 259);
assert.equal(dry.byDataset.calendar, 2);
assert.equal(dry.byDataset.statements, 22);

const tempDir2 = mkdtempSync(resolve(tmpdir(), "yahoo-full-runner-"));
const dbPath2 = resolve(tempDir2, "runner.db");
{
  const conn = openDatabase(dbPath2);
  applySqliteMigrations(conn);
  conn.close();
}
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath2;

let seq = 0;
const fakeFullFetch: any = async (url: string, init: any = {}) => {
  if (url === "https://fc.yahoo.com/") return response("", 200, { "set-cookie": "A=1; Path=/", "content-type": "text/plain" });
  if (url.includes("/v1/test/getcrumb")) return response("SECRET_CRUMB", 200, { "content-type": "text/plain" });
  const u = new URL(url);
  if (u.hostname === "finance.yahoo.com" && u.pathname === "/app.js") {
    return response('fetch("/v1/finance/new-public?symbol=AAPL")', 200, { "content-type": "application/javascript" });
  }
  if (u.pathname === "/v1/finance/new-public") {
    return response(JSON.stringify({ ok: true, n: ++seq, future: [{ nested: "kept" }] }));
  }
  if (u.hostname === "finance.yahoo.com") {
    return response('<html><script src="/app.js"></script></html>', 200, { "content-type": "text/html" });
  }
  if (u.pathname.includes("/v7/finance/options/AAPL")) {
    const date = u.searchParams.get("date");
    if (!date) {
      return response(JSON.stringify({ optionChain: { result: [{ expirationDates: [1700000000, 1702592000], options: [{ expirationDate: 1700000000, calls: [{ contractSymbol: "AAPL231114C00042000", strike: 42, expiration: 1700000000 }], puts: [] }], underlyingSymbol: "AAPL" }] } }));
    }
    return response(JSON.stringify({ optionChain: { result: [{ expirationDates: [1700000000, Number(date)], options: [{ expirationDate: Number(date), calls: [{ contractSymbol: "AAPL231214C00042000", strike: 42, expiration: Number(date) }], puts: [] }], underlyingSymbol: "AAPL" }] }, n: ++seq }));
  }
  if (u.pathname.startsWith("/v1/finance/screener")) {
    let offset = 0;
    let pageSize = 250;
    let tag = u.pathname;
    if (init.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}"));
      offset = Number(body.offset ?? 0);
      pageSize = Number(body.size ?? 250);
    } else {
      offset = Number(u.searchParams.get("start") ?? 0);
      pageSize = Number(u.searchParams.get("count") ?? 250);
      tag = String(u.searchParams.get("scrIds") ?? tag);
    }
    const n = Math.max(0, Math.min(pageSize, 623 - offset));
    const rawCriteria = {
      quoteType: "EQUITY", sortField: "ticker", sortType: "DESC",
      query: { operator: "and", operands: [{ operator: "eq", operands: ["region", "us"] }] },
    };
    const quotes = Array.from({ length: n }, (_, i) => ({
      symbol: `S${String(623 - offset - i).padStart(3, "0")}`, region: "US", exchange: "NMS", quoteType: "EQUITY", idx: ++seq,
    }));
    return response(JSON.stringify({ finance: { result: [{
      total: 623, start: offset, count: n, quotes, rawCriteria, snapshotId: "us-equities-v1",
    }] }, tag, offset }));
  }
  if (u.pathname === "/v1/finance/search") {
    const start = Number(u.searchParams.get("start") ?? 0);
    const n = start === 0 ? 50 : start === 50 ? 10 : 0;
    const news = Array.from({ length: n }, (_, i) => ({ uuid: `${start + i}`, title: `N${start + i}`, idx: ++seq }));
    return response(JSON.stringify({ news, quotes: [], start }));
  }
  if (u.pathname.startsWith("/v1/finance/sectors/")) {
    return Response.json({ data: { key: u.pathname.split("/").at(-1), industries: [{ key: "semiconductors" }] } });
  }
  if (u.pathname.startsWith("/v1/finance/industries/")) {
    return Response.json({ data: { key: "semiconductors" } });
  }
  if (u.pathname === "/v7/finance/quote") {
    return response(JSON.stringify({ quoteResponse: { result: [{ symbol: "AAPL", region: "US", price: 9007199254740993 }] }, n: ++seq }));
  }
  if (u.pathname.includes("/timeseries/")) {
    const keys = u.searchParams.get("type")!.split(",");
    if (keys[0] === "shares_out") return Response.json({ timeseries: { result: [{
      meta: { symbol: ["AAPL"], type: keys }, timestamp: [1700000000], shares_out: [15000000000],
    }] } });
    return Response.json({ timeseries: { result: keys.map(key => ({
      meta: { type: [key], symbol: ["AAPL"] }, [key]: Number(u.searchParams.get("period2")) * 1000 < Date.parse("2026-09-30") ? [] : [{ asOfDate: "2026-09-30", periodType: key.split("_")[1], currencyCode: "USD", restatedValue: { raw: 42 } }],
    })) } });
  }
  if (u.pathname.includes("/quoteSummary/")) return Response.json({ quoteSummary: { result: [{ price: { symbol: "AAPL", regularMarketPrice: 42 } }] } });
  if (u.pathname.includes("/chart/")) return Response.json({ chart: { result: [{
    meta: { symbol: "AAPL", dataGranularity: u.searchParams.get("interval") },
    timestamp: [Number(u.searchParams.get("period1"))], indicators: { quote: [{ close: [101] }] },
  }] } });
  if (u.pathname.includes("/download/")) return response("Date,Close\n2026-09-30,42", 200, { "content-type": "text/csv" });
  if (u.pathname.includes("/insights")) return Response.json({ finance: { result: { symbol: "AAPL", research: [1] } } });
  if (u.pathname.endsWith("/visualization")) return Response.json({ finance: { result: [{ rows: [["AAPL"]] }] } });
  if (u.pathname.endsWith("/lookup")) return Response.json({ finance: { result: [{ documents: [{ symbol: "AAPL" }] }] } });
  if (u.pathname.includes("/recommendationsbysymbol/")) return Response.json({ finance: { result: [{ recommendedSymbols: [{ symbol: "MSFT" }] }] } });
  return Response.json({ finance: { result: [{ symbol: "AAPL" }] } });
};

const runTransport = new YahooCaptureTransport({ fetcher: fakeFullFetch, now: () => 1_800_000_000_000, sleep: async () => {} });
const fullReport = await runYahooFull(
  { symbols: ["AAPL"], regions: ["US"], includeDiscovery: true, streamSeconds: 1 },
  {
    transport: runTransport,
    now: () => Date.UTC(2026, 11, 23),
    streamCapture: async (symbol, input) => ({
      symbol,
      url: "wss://streamer.finance.yahoo.com/?version=2",
      requestedSeconds: input.seconds,
      connected: true,
      verified: true,
      startedAt: "2026-12-23T00:00:00.000Z",
      finishedAt: "2026-12-23T00:00:01.000Z",
      frames: [{
        receivedAt: "2026-12-23T00:00:00.500Z",
        sequence: 1,
        type: "pricing",
        rawMessageBase64: "CgRBQVBMFUblqkMYoIeFv9RoKgNOTVMwCDgBRXeflj1I2MeNBmUAnIA+2AEE9QIAnIA+/QJ3n5Y9",
        decoded: { id: symbol, price: 341.79 },
        unknownFields: [{ field: 46, wireType: 5, value: "009c803e" }],
      }],
      gaps: [],
      closeReason: "window-elapsed",
      errors: [],
    }),
  }
);
if (fullReport.status !== "success") console.error(JSON.stringify(await storage.readYahooCoverage({ runId: fullReport.runId, status: "limited", limit: 100 }), null, 2));
assert.equal(fullReport.status, "success", JSON.stringify({ tasks: fullReport.tasks, issues: fullReport.issues }));
assert.equal(fullReport.tasks.complete > 150, true);
assert.ok(fullReport.requestsUsed > 150);
const streamCoverage = await storage.readYahooCoverage({ runId: fullReport.runId, dataset: "stream" });
assert.equal(streamCoverage.length, 1);
assert.equal(streamCoverage[0].status, "complete");
assert.ok(streamCoverage[0].leafCount > 10);
const optCoverage = await storage.readYahooCoverage({ runId: fullReport.runId, dataset: "options" });
assert.equal(optCoverage.length, 2, JSON.stringify(optCoverage));
assert.ok(optCoverage.every((c) => c.status === "complete"));
const marketCoverage = await storage.readYahooCoverage({ runId: fullReport.runId, dataset: "market" });
assert.ok(marketCoverage.some((c) => c.variant === "summary"), "quote region must expand market tasks");
const screenCoverage = await storage.readYahooCoverage({ runId: fullReport.runId, dataset: "screener" });
assert.ok(screenCoverage.some((c) => c.variant === "custom:region:500"), "custom screener must reach the short tail at offset 123");
const searchCoverage = await storage.readYahooCoverage({ runId: fullReport.runId, dataset: "search" });
assert.ok(searchCoverage.some((c) => c.variant === "start:50"), "search must continue to next page");
const dynamicLeaves = await storage.queryYahooLeaves({ runId: fullReport.runId, dataset: "dynamic", limit: 100 });
assert.ok(dynamicLeaves.rows.some((r) => r.text === "kept"), "dynamic endpoint leaves must be queryable");

const budgetTransport = new YahooCaptureTransport({ fetcher: fakeFullFetch, now: () => 1_800_000_000_000, sleep: async () => {} });
const paused = await runYahooFull(
  { symbols: ["AAPL"], includeDiscovery: false, maxRequests: 4 },
  { transport: budgetTransport, now: () => Date.UTC(2026, 11, 23) }
);
assert.equal(paused.status, "paused");
assert.equal(paused.requestsUsed, 4);
const resumed = await resumeYahooFull(paused.runId, {
  transport: new YahooCaptureTransport({ fetcher: fakeFullFetch, now: () => 1_800_000_000_000, sleep: async () => {} }),
  maxRequests: 2000,
});
assert.equal(resumed.status, "success", JSON.stringify({ status: resumed.status, tasks: resumed.tasks }));
assert.ok(resumed.requestsUsed > paused.requestsUsed);

closeStorageBackend();
rmSync(tempDir2, { recursive: true, force: true });
console.log("yahoo full runner tests: all checks passed");

// ── T5: intraday pages advance by request boundary, not Yahoo's appended bar ──
import { MockAgent, setGlobalDispatcher } from "undici";

const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);
const seenIntradayWindows: Array<{ p1: string; p2: string }> = [];
agent.get("https://query1.finance.yahoo.com").intercept({
  path: (p: string) => p.startsWith("/v8/finance/chart/AAPL?") && p.includes("interval=1m"),
  method: "GET",
}).reply((opts: any) => {
  const u = new URL(`https://query1.finance.yahoo.com${opts.path}`);
  const p1 = Number(u.searchParams.get("period1"));
  const p2 = Number(u.searchParams.get("period2"));
  seenIntradayWindows.push({ p1: String(p1), p2: String(p2) });
  const first = p1 + 60;
  const appendedOutside = p2 + 600;
  return {
    statusCode: 200,
    data: JSON.stringify({
      chart: {
        result: [{
          timestamp: [first, first + 60, appendedOutside],
          indicators: { quote: [{ close: [1, 2, 3], open: [1, 2, 3], high: [1, 2, 3], low: [1, 2, 3], volume: [10, 20, 30] }] },
        }],
        error: null,
      },
    }),
    responseOptions: { headers: { "content-type": "application/json" } },
  };
}).persist();
const canary = await import("./yahoo-canary-client.js");
const from = "2026-12-01";
const to = "2026-12-15";
const intraday = await canary.fetchYahooIntradayBars("AAPL", "1m", from, to);
assert.ok(seenIntradayWindows.length >= 2, `expected multiple windows, got ${seenIntradayWindows.length}`);
assert.equal(Number(seenIntradayWindows[1].p1), Number(seenIntradayWindows[0].p2) - 86400, "retain a day of volume context");
assert.equal(intraday.some((b) => b.close === 3), false, "out-of-window appended bar must be filtered");
assert.equal(new Set(intraday.map((b) => b.ts)).size, intraday.length);
agent.close();
console.log("yahoo legacy pagination tests: all checks passed");

// ── T4b: bounded WebSocket pricing capture and protobuf decoding ──────────────
import {
  captureYahooStreamWindow,
  decodePricingFrame,
  streamCaptureRecord,
  type StreamSocket,
} from "../src/providers/yahoo-stream.js";

const sampleFrame = "CgRBQVBMFUblqkMYoIeFv9RoKgNOTVMwCDgBRXeflj1I2MeNBmUAnIA+2AEE9QIAnIA+/QJ3n5Y9";
const decodedSample = decodePricingFrame(sampleFrame);
assert.equal(decodedSample.fields.id, "AAPL");
assert.equal(decodedSample.fields.price, 341.79119873046875);
assert.equal(decodedSample.fields.time, 1798046786000);
assert.equal(decodedSample.unknownFields.length, 2, "future protobuf fields must stay auditable");

function fakeSocket(emitMessage: boolean): (url: string, headers: Record<string, string>) => StreamSocket {
  return () => {
    const sock: any = {
      readyState: 0,
      onopen: null, onmessage: null, onerror: null, onclose: null,
      sent: [],
      send(data: string) {
        this.sent.push(data);
        if (emitMessage) {
          setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: "pricing", message: sampleFrame }) }), 5);
        }
      },
      close() { this.readyState = 3; },
    };
    setTimeout(() => { sock.readyState = 1; sock.onopen?.({}); }, 0);
    return sock;
  };
}
const streamTask = makeTask({
  dataset: "stream", scopeKey: "symbol:AAPL", variant: "window:1s",
  request: { host: "streamer.finance.yahoo.com", method: "GET", path: "/", query: { version: "2" }, purpose: "stream" },
});
const liveWindow = await captureYahooStreamWindow("AAPL", { seconds: 1, createSocket: fakeSocket(true), now: () => 1_800_000_000_000 });
assert.equal(liveWindow.connected, true);
assert.equal(liveWindow.verified, true);
assert.equal(liveWindow.frames.length, 1);
assert.equal(liveWindow.gaps.length, 0);
const streamCapture = await streamCaptureRecord("AAPL", liveWindow, streamTask.taskKey, "symbol:AAPL", "window:1s");
assert.equal(streamCapture.status, 200);
assert.ok(streamCapture.leaves.some((l) => l.pointer.endsWith("/decoded/id") && l.text === "AAPL"));
assert.ok(streamCapture.leaves.some((l) => l.pointer.endsWith("/unknownFields/0/field") && l.text === "46"));
const handshakeOnly = await captureYahooStreamWindow("AAPL", { seconds: 1, createSocket: fakeSocket(false), now: () => 1_800_000_000_000 });
assert.equal(handshakeOnly.connected, true);
assert.equal(handshakeOnly.verified, false, "handshake alone must not count as received market data");
const handshakeCapture = await streamCaptureRecord("AAPL", handshakeOnly, streamTask.taskKey, "symbol:AAPL", "window:1s");
assert.equal(handshakeCapture.status, 206);
console.log("yahoo stream tests: all checks passed");
