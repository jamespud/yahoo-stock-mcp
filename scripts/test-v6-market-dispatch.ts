import { useMockAgent } from "./offline-providers.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { MockAgent, Response } from "undici";
import type { Capture, YahooTask } from "../src/providers/yahoo-contracts.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { execute } from "../src/services/yahoo-command.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";

const original = { ...process.env };
let tmp: string;
let db: Awaited<ReturnType<typeof sqliteDatabase>>;
beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "market-dispatch-"));
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = join(tmp, "archive.db");
  process.env.YAHOO_STOCK_MCP_OBJECT_ROOT = join(tmp, "objects");
  const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
  applySqliteMigrations(conn);
  conn.close();
  db = await sqliteDatabase();
});
afterEach(() => {
  closeStorageBackend();
  for (const key of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_OBJECT_ROOT"]) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
  rmSync(tmp, { recursive: true, force: true });
});

const universe = { universe: ["US"], datasets: ["quote"], includeDiscovery: false };
const stock = { symbols: ["AAPL"], datasets: ["quote"], includeDiscovery: false };
const quote = (symbol: string, extra = {}) => ({
  quoteResponse: { result: [{ symbol, regularMarketPrice: 42, ...extra }] },
});
const screen = (task: YahooTask, symbols: string[], total = symbols.length) => ({
  finance: { result: [{ start: (task.request.body as any)?.offset ?? 0, total, rawCriteria: task.request.body,
    quotes: symbols.map(symbol => ({ symbol, region: "US", exchange: "NMS", quoteType: "EQUITY" })) }] },
});

function fixture(reply: (task: YahooTask) => unknown, now = Date.now) {
  return { async capture(task: YahooTask): Promise<Capture> {
    const bodyText = JSON.stringify(reply(task));
    return { ...task, ...task.request, id: randomUUID(), status: 200, fetchedAt: new Date(now()).toISOString(),
      query: {}, body: JSON.stringify(task.request.body) ?? null, bodyText, byteLength: Buffer.byteLength(bodyText),
      digest: createHash("sha256").update(bodyText).digest("hex"), contentType: "application/json",
      leaves: [], redactedPaths: [], dynamic: false, error: null };
  } };
}

test("a transient boundary failure only retries the missing check and then freezes both pages", async () => {
  let fail = true;
  const transport = fixture(t => {
    if (t.dataset === "quote") return quote(t.scopeKey.slice(7));
    if (fail && t.variant === "custom:region:check:0") {
      fail = false;
      throw Error("offline");
    }
    return screen(t, [(t.request.body as any).offset ? "A" : "Z"], 2);
  });
  const first = await execute(universe, { transport });
  assert.equal(first.exitCode, 1);
  const recovered = await execute({ resume: first.id }, { transport });
  assert.equal(recovered.exitCode, 0);
  assert.equal(recovered.report?.screens?.[0].matched, 2);
  assert.equal(recovered.report?.requestsUsed, 7);
});

test("empty regional evidence cannot seal a complete directory", async () => {
  const r = await execute(universe, { transport: fixture(t => screen(t, [])) });
  assert.equal(r.exitCode, 2);
  assert.equal(r.report?.screens?.[0].memberComplete, false);
});

test("universe quotes must agree with the frozen listing on resume", async () => {
  const first = await execute(universe, { transport: fixture(t => screen(t, ["AAPL"])), maxRequests: 1 });
  assert.equal(first.exitCode, 2);
  const r = await execute({ resume: first.id }, { maxRequests: 2, transport: fixture(() =>
    quote("AAPL", { exchange: "NYQ", quoteType: "EQUITY", market: "us_market" })) });
  assert.equal(r.exitCode, 1);
  assert.equal(r.report?.tasks.failed, 1);
});

test("first seen uses capture time even when processed later", async () => {
  const now = () => Date.UTC(2025, 0, 1);
  await execute(universe, { now, transport: fixture(t => t.dataset === "quote" ? quote("AAPL") : screen(t, ["AAPL"]), now) });
  assert.equal(db.prepare("SELECT first_seen FROM yahoo_members").get().first_seen, now());
});

function authenticated(data: () => Response, now = Date.now, advance = () => {}) {
  return new YahooCaptureTransport({ now, fetcher: async url => {
    advance();
    if (url.includes("fc.yahoo.com")) return new Response("cookie", { headers: { "set-cookie": "A=1" } });
    if (url.includes("getcrumb")) return new Response("crumb");
    return data();
  } });
}

test("duplicate object-form criteria cannot become equivalent through JSON.parse", async () => {
  const raw = '{"quoteType":"OPTION","quoteType":"EQUITY","sortField":"ticker","sortType":"DESC",' +
    '"query":{"operator":"and","operands":[{"operator":"eq","operands":["region","us"]}]}}';
  const transport = authenticated(() => new Response('{"finance":{"result":[{"start":0,"total":1,' +
    '"quotes":[{"symbol":"AAPL","region":"US","exchange":"NMS","quoteType":"EQUITY"}],"rawCriteria":' + raw + '}]}}'));
  const r = await execute(universe, { transport, maxRequests: 4 });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_screen_evidence WHERE rule_equivalent=1").get().n, 0);
  assert.equal(r.exitCode, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_member_versions WHERE member_complete=1").get().n, 0);
});

test("successful HTTP stages within timeout can span the original lease", async () => {
  let clock = Date.UTC(2026, 11, 23, 23, 59);
  const now = () => clock;
  const transport = authenticated(() => Response.json(quote("AAPL")), now, () => { clock += 21000; });
  const r = await execute(stock, { now, transport });
  assert.equal(r.exitCode, 0);
  assert.equal(r.report?.requestsUsed, 3);
  assert.equal(r.report?.captures, 1);
});

test("required failure outranks budget pause without losing pending work", async () => {
  const r = await execute({ ...stock, datasets: ["quote", "summary"] }, {
    transport: fixture(() => quote("MSFT")), maxRequests: 1,
  });
  assert.equal(r.exitCode, 1);
  assert.equal(r.report?.tasks.pending, 1);
  assert.equal(r.report?.tasks.failed, 1);
});

test("an expired slice cannot dispatch after synchronous preparation", async () => {
  const r = await execute(stock, { timeBudgetMs: 10, transport: fixture(() => quote("AAPL")),
    onCreated: async () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } });
  assert.equal(r.report?.requestsUsed, 0);
  assert.equal(r.status, "paused");
});

test("a slice that expires during cookie processing cannot pay for the next auth send", async () => {
  let clock = Date.UTC(2026, 11, 24);
  const now = () => clock;
  const transport = authenticated(() => Response.json(quote("AAPL")), now, () => { clock += 21_000; });
  const result = await execute(stock, { transport, now, timeBudgetMs: 20_000 });
  assert.equal(result.report?.requestsUsed, 1);
  assert.equal(result.status, "paused");
  assert.equal(result.report?.tasks.pending, 1);
});

test("symbol and explicit search share identical pages under a single request ceiling", async () => {
  const r = await execute({ ...stock, queries: ["AAPL"], datasets: ["search"], maxRequests: 1 },
    { transport: fixture(() => ({ news: [] })) });
  assert.equal(r.status, "limited");
  assert.equal(r.reports?.reduce((n, report) => n + report.captures, 0), 2);
  assert.equal(r.reports?.reduce((n, report) => n + report.requestsUsed, 0), 1);
});

test("market and universe share rechecks but never reuse the original page as its check", async () => {
  const r = await execute({ regions: ["US"], universe: ["US"], datasets: ["screener"], depth: 0 },
    { transport: fixture(t => t.request.method === "GET" ? screen(t, []) :
      screen(t, [(t.request.body as any).offset ? "A" : "Z"], 2)) });
  assert.equal(r.reports?.filter(report => report.screens?.some(s => s.memberComplete && s.matched === 2)).length, 2);
  const rows = db.prepare("SELECT variant,SUM(attempts) n FROM yahoo_tasks WHERE variant LIKE 'custom:region:%' GROUP BY variant").all();
  assert.deepEqual(rows.map((row: any) => row.n), [1, 1, 1, 1]);
});

test("ten paid sends include a background request and ignore unfunded selections", async () => {
  const transport = authenticated(() => Response.json(quote("AAPL")));
  await execute({ symbols: ["AAPL", "AMZN", "IBM", "MSFT", "NVDA"], datasets: ["quote", "summary", "options"],
    includeDiscovery: false }, { transport, maxRequests: 10 });
  assert.equal(db.prepare("SELECT SUM(attempts) n FROM yahoo_tasks WHERE layer=3").get().n, 1);
  assert.equal(db.prepare("SELECT slot FROM yahoo_scheduler_state").get().slot, 10);
});

test("resuming after the original subscription deadline cannot start another handshake", async () => {
  let clock = Date.UTC(2026, 11, 24);
  const now = () => clock;
  const controller = new AbortController();
  const streamCapture = async (symbol: string, { seconds }: { seconds: number }) => {
    const startedAt = new Date(clock).toISOString();
    clock += 3000;
    controller.abort();
    return { symbol, requestedSeconds: seconds, url: "wss://streamer.finance.yahoo.com/", connected: true,
      verified: false, frames: [], gaps: [], errors: [], startedAt, finishedAt: new Date(clock).toISOString(),
      closeReason: "aborted" };
  };
  const first = await execute({ ...stock, datasets: ["stream"], streamSeconds: 10 },
    { now, signal: controller.signal, streamCapture });
  assert.equal(first.report?.tasks.pending, 1);
  clock += 3600000;
  const last = await execute({ resume: first.id }, { now, streamCapture, maxRequests: 2 });
  assert.equal(last.report?.requestsUsed, 1);
  assert.equal(last.status, "limited");
  assert.equal(last.report?.tasks.pending ?? 0, 0);
});

test("the request timeout also interrupts a stalled response reader", async () => {
  const transport = new YahooCaptureTransport({
    timeoutMs: 15,
    maxRetries: 0,
    fetcher: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(8)); },
    })),
  });
  const stop = new AbortController();
  const guard = setTimeout(() => stop.abort(), 500);
  try {
    const r = await execute({ queries: ["AAPL"], includeDiscovery: false }, { transport, signal: stop.signal });
    assert.equal(r.exitCode, 1);
    assert.equal(db.prepare("SELECT received_bytes FROM yahoo_budget_attempts").get().received_bytes, 8);
    assert.equal(db.prepare("SELECT http_status FROM yahoo_captures").get().http_status, 0);
  } finally {
    clearTimeout(guard);
  }
});

test("renewal never lets an expired generation publish over a successor", async () => {
  const { claim } = await import("../src/storage/yahoo-work.js");
  const { listYahooTasks } = await import("../src/storage/yahoo-full.js");
  let clock = Date.UTC(2026, 11, 23, 23, 59);
  const now = () => clock;
  let runId: string;
  let generation: number | undefined;
  const transport = new YahooCaptureTransport({ now, fetcher: async url => {
    clock += 21000;
    if (url.includes("fc.yahoo.com")) return new Response("", { headers: { "set-cookie": "A=1" } });
    if (url.includes("getcrumb")) return new Response("crumb");
    const [task] = await listYahooTasks(runId);
    clock = db.prepare("SELECT expires_at FROM yahoo_work_claims WHERE generation=1").get().expires_at;
    generation = claim(db, runId, task, clock)?.generation;
    return Response.json(quote("AAPL"));
  } });
  await assert.rejects(execute(stock, { transport, now, onPlanned(id) { runId = id; } }), /STALE_LEASE/);
  assert.equal(generation, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_captures").get().n, 0);
  assert.equal(db.prepare("SELECT SUM(requests) n FROM yahoo_budget_attempts").get().n, 3);
});

test("a verified stream reaching its original cutoff is not a cancellation", async () => {
  let clock = Date.UTC(2026, 11, 23);
  const start = clock;
  const r = await execute({ ...stock, datasets: ["stream"], streamSeconds: 1 }, {
    now: () => clock,
    onCreated: async () => { clock += 960; },
    streamCapture: async (symbol, { seconds, signal }) => {
      const startedAt = new Date(clock).toISOString();
      await new Promise<void>(resolve => {
        const guard = setTimeout(resolve, 300);
        signal?.addEventListener("abort", () => { clearTimeout(guard); resolve(); }, { once: true });
      });
      clock = start + 1000;
      const finishedAt = new Date(clock).toISOString();
      return { symbol, requestedSeconds: seconds, url: "wss://streamer.finance.yahoo.com/", connected: true,
        verified: true, frames: [{ receivedAt: startedAt, sequence: 1, type: "pricing", rawMessageBase64: "AQ==",
          decoded: { id: symbol, price: 42 }, unknownFields: [] }],
        gaps: [{ from: finishedAt, to: new Date(clock + 960).toISOString(), reason: "aborted" }],
        errors: [], startedAt, finishedAt, closeReason: "aborted" };
    },
  });
  assert.equal(r.exitCode, 0);
  assert.equal(r.report?.requestsUsed, 1);
});

test("foreground authentication cannot spend the tenth slot when unauthenticated background work is ready", async () => {
  db.prepare("UPDATE yahoo_scheduler_state SET slot=8").run();
  const transport = new YahooCaptureTransport({ fetcher: async url => {
    if (url.includes("fc.yahoo.com")) return new Response("", { headers: { "set-cookie": "A=1" } });
    if (url.includes("getcrumb")) return new Response("crumb");
    return Response.json({ news: [] });
  } });
  const r = await execute({ ...stock, datasets: ["quote", "search"] }, { transport, maxRequests: 2 });
  assert.equal(r.status, "paused");
  assert.equal(db.prepare("SELECT attempts FROM yahoo_tasks WHERE dataset='search'").get().attempts, 1);
  assert.equal(db.prepare("SELECT slot FROM yahoo_scheduler_state").get().slot, 10);
});

test("one native group pays for authentication once across symbol dispatches", async t => {
  const agent = new MockAgent();
  useMockAgent(agent);
  t.after(() => agent.close());
  agent.get("https://fc.yahoo.com").intercept({ path: "/" })
    .reply(200, "", { headers: { "set-cookie": "a=b" } }).persist();
  agent.get("https://query2.finance.yahoo.com").intercept({ path: "/v1/test/getcrumb" }).reply(200, "test").persist();
  agent.get("https://query1.finance.yahoo.com").intercept({ path: /\/v7\/finance\/quote\?/ })
    .reply(({ path }) => ({ statusCode: 200, data: quote(new URL(path, "https://fixture").searchParams.get("symbols")!) }))
    .persist();
  const r = await execute({ ...stock, symbols: ["AAPL", "MSFT"] }, { maxRequests: 4 });
  assert.deepEqual(r.reports?.map(report => report.tasks.complete), [1, 1]);
  assert.equal(r.exitCode, 0);
  assert.equal(r.reports?.reduce((sum, report) => sum + report.requestsUsed, 0), 4);
});
