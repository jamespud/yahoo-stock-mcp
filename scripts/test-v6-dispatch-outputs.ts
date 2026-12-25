import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Response } from "undici";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { execute } from "../src/services/yahoo-command.js";
import { prepareRun } from "../src/services/yahoo-full.service.js";
import { createYahooRun } from "../src/storage/yahoo-full.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";
import type { YahooTask } from "../src/providers/yahoo-contracts.js";
let tmp: string;
let db: any;
let calls: string[];
const previous = { ...process.env };
beforeEach(async () => {
  tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-exec-"));
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = resolve(tmp, "test.db");
  delete process.env.YAHOO_STOCK_MCP_OBJECT_ROOT;
  const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
  applySqliteMigrations(conn);
  conn.close();
  db = await sqliteDatabase();
  calls = [];
});
afterEach(() => {
  closeStorageBackend();
  for (const k of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_OBJECT_ROOT"]) {
    if (previous[k] == null) delete process.env[k];
    else process.env[k] = previous[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

const quotes = { symbols: ["AAPL", "MSFT"], datasets: ["quote"], includeDiscovery: false };
const transport = {
  async capture(t: YahooTask) {
    calls.push(t.scopeKey);
    const bodyText = JSON.stringify({
      quoteResponse: { result: [{ symbol: t.scopeKey.slice(7), regularMarketPrice: 42 }] },
    });
    return {
      ...t,
      ...t.request,
      body: t.request.body ? JSON.stringify(t.request.body) : null,
      id: randomUUID(),
      status: 200,
      fetchedAt: new Date().toISOString(),
      bodyText,
      byteLength: Buffer.byteLength(bodyText),
      contentType: "application/json",
      digest: createHash("sha256").update(bodyText).digest("hex"),
      leaves: [],
      redactedPaths: [],
      error: null,
    };
  },
} as any;
afterEach(() => {
  if (previous.YAHOO_STOCK_MCP_PYTHON) process.env.YAHOO_STOCK_MCP_PYTHON = previous.YAHOO_STOCK_MCP_PYTHON;
  else delete process.env.YAHOO_STOCK_MCP_PYTHON;
});
test("default download restriction is a visible diagnostic and explicit download remains required", async () => {
  for (const explicit of [false, true]) {
    const plan = prepareRun(
      db,
      { symbols: ["AAPL"], includeDiscovery: false, ...(explicit ? { datasets: ["quote", "extensions"] } : {}) },
      Date.now(),
    );
    plan.tasks = plan.tasks.filter((t: YahooTask) => t.dataset === "quote" || t.variant === "download");
    const { id } = await createYahooRun(plan);
    const result = await execute(
      { resume: id },
      {
        transport: {
          ...transport,
          async capture(t: YahooTask) {
            const c = await transport.capture(t);
            return t.variant === "download" ? { ...c, status: 401 } : c;
          },
        },
      },
    );
    assert.equal(result.report?.tasks.restricted, 1);
    assert.equal(result.exitCode, explicit ? 2 : 0);
  }
});
const analytics = { ...quotes, outputs: ["analytics"] as ["analytics"] };
test("preflight obeys slice and resume repeats dependency check before HTTP", async () => {
  const slow = resolve(tmp, "slow");
  writeFileSync(slow, "#!/bin/sh\nexec sleep 0.7\n", { mode: 0o755 });
  process.env.YAHOO_STOCK_MCP_PYTHON = slow;
  const start = Date.now();
  const result = await execute(analytics, { timeBudgetMs: 50, transport });
  assert.ok(Date.now() - start < 500);
  assert.equal(result.status, "paused");
  assert.ok(result.id);
  assert.equal(calls.length, 0);
  process.env.YAHOO_STOCK_MCP_PYTHON = "/missing";
  const retry = await execute({ resume: result.id }, { transport });
  assert.equal(retry.exitCode, 1);
  assert.equal(calls.length, 0);
});
test("build slice is resumable by group without re-fetching or spawning a second build", async () => {
  const slow = resolve(tmp, "slow");
  const log = resolve(tmp, "log");
  writeFileSync(
    slow,
    `#!/bin/sh
 if [ "$3" = build ]; then echo "$5" >>"${log}"; sleep 0.9; exit 1; fi
 echo '{"state":"complete"}'
 `,
    { mode: 0o755 },
  );
  process.env.YAHOO_STOCK_MCP_PYTHON = slow;
  const start = Date.now();
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (existsSync(log)) controller.abort();
  }, 10);
  const result = await execute(analytics, { timeBudgetMs: 5000, signal: controller.signal, transport }).finally(() =>
    clearInterval(timer),
  );
  assert.ok(Date.now() - start < 5000);
  assert.equal(result.status, "paused");
  const job = result.parts.at(-1)!;
  assert.match(job.id, /^gen-/);
  const next = await execute({ resume: result.id }, { timeBudgetMs: 50, transport });
  assert.equal(next.parts.at(-1)?.id, job.id);
  assert.equal(calls.length, 2);
  const final = await execute({ resume: result.id }, { transport });
  assert.equal(final.exitCode, 1);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1);
  assert.equal(final.parts.at(-1)?.id, job.id);
});
test("stock refresh persists one mapped Yahoo run and only requested chart intervals", async () => {
  db.exec("INSERT INTO instruments(symbol,yahoo_symbol) VALUES('LOCAL','AAPL')");
  const { refreshStock } = await import("../src/services/yahoo-stock-refresh.js");
  const first = await refreshStock("LOCAL", "incremental", "15m", { transport, signal: AbortSignal.abort() });
  assert.equal(first.status, "paused");
  assert.equal(calls.length, 0);
  assert.equal(first.resumeId, first.id);
  const row = db.prepare("SELECT * FROM yahoo_stock_refresh WHERE run_id=?").get(first.id);
  assert.equal(row.symbol, "LOCAL");
  const list = db
    .prepare(
      "SELECT DISTINCT json_extract(query_json,'$.interval') val FROM yahoo_tasks WHERE run_id=? AND dataset='chart' ORDER BY val",
    )
    .all(first.id);
  assert.deepEqual(
    list.map((r: any) => r.val),
    ["15m", "1d"],
  );
  const run = db.prepare("SELECT manifest_json FROM yahoo_runs WHERE id=?").get(first.id);
  assert.deepEqual(JSON.parse(run.manifest_json).symbols, ["AAPL"]);
  assert.deepEqual(JSON.parse(run.manifest_json).outputs, ["standard"]);
});
test("market schedule honors early close, template changes and rolling windows independently", async () => {
  const { marketSessions, recordSessions, planRefresh } = await import("../src/services/yahoo-refresh-clock.js");
  const open = Date.parse("2026-12-24T09:30:00-05:00"),
    close = Date.parse("2026-12-24T13:00:00-05:00");
  const input = { symbols: ["AAPL"], regions: ["US"], includeDiscovery: false };
  recordSessions(
    db,
    marketSessions("US", {
      finance: {
        marketTimes: [
          {
            marketTime: [
              { id: "US", open: "2026-12-24T09:30:00-05:00", close: "2026-12-24T13:00:00-05:00" },
              { id: "JP", open: "2026-12-25T09:30:00+09:00", close: "2026-12-25T13:00:00+09:00" },
            ],
          },
        ],
      },
    }),
    open,
  );
  const start = planRefresh(db, input, open);
  const during = planRefresh(db, input, open + 300000, start.state);
  assert.deepEqual(during.layers, [3]);
  const closing = planRefresh(db, input, close, during.state);
  assert.ok(closing.layers.includes(1));
  assert.ok(!planRefresh(db, input, close + 1000, closing.state).layers.length);
  db.prepare(
    "INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at) VALUES('tpl','{}','v','success','x','x')",
  ).run();
  db.prepare("INSERT INTO yahoo_template_versions VALUES('tpl','url','changed','x','[]','[]','parsed')").run();
  const news = planRefresh(db, input, close + 2000, closing.state);
  assert.deepEqual(news.layers, [2]);
  db.exec(
    "INSERT INTO instruments(id,symbol) VALUES(1,'AAPL');INSERT INTO company_events(instrument_id,event_type,event_date) VALUES(1,'EARNINGS','2026-12-24')",
  );
  const disclosed = planRefresh(db, input, close + 3000, news.state);
  assert.deepEqual(disclosed.layers, [2]);
  const holiday = planRefresh(db, input, close + 86400000, disclosed.state);
  assert.ok(!holiday.layers.includes(1));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_market_sessions").get().n, 1);
});
test("scheduled close reuses frozen membership, projects one quote and avoids a holiday refresh", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  const open = "2026-12-24T09:30:00-05:00",
    close = "2026-12-24T13:00:00-05:00";
  let now = Date.parse(open);

  const opts = {
    transport: {
      ...transport,
      async capture(task: YahooTask) {
        const result = await transport.capture(task);
        if (task.variant === "time") {
          const bodyText = JSON.stringify({ finance: { marketTimes: [{ marketTime: [{ id: "us", open, close }] }] } });
          return {
            ...result,
            bodyText,
            byteLength: bodyText.length,
            digest: createHash("sha256").update(bodyText).digest("hex"),
          };
        }
        if (task.dataset !== "screener") return result;
        const bodyText = JSON.stringify({
          finance: {
            result: [
              {
                rawCriteria: task.request.body,
                total: 1,
                start: 0,
                quotes: [{ symbol: "AAPL", quoteType: "EQUITY", exchange: "NMS", region: "US" }],
              },
            ],
          },
        });
        return {
          ...result,
          bodyText,
          byteLength: bodyText.length,
          digest: createHash("sha256").update(bodyText).digest("hex"),
        };
      },
    },
    maxRequests: 10,
    now: () => now,
  };
  const manifest = {
    universe: ["US"],
    datasets: ["quote"],
    outputs: ["standard"] as ["standard"],
    includeDiscovery: false,
  };
  const start = await schedule(manifest, opts);
  assert.equal(start.exitCode, 0, JSON.stringify(start.parts));
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_market_sessions").get().n, 1);
  calls = [];
  now = Date.parse(close) - 1000;
  await schedule(manifest, opts);
  assert.deepEqual(calls, []);
  now += 1000;
  const renewed = await schedule(manifest, opts);
  assert.deepEqual(calls, ["symbol:AAPL"]);
  assert.equal(renewed.exitCode, 0, JSON.stringify(renewed.parts));
  assert.equal(
    db.prepare("SELECT last_calendar_version FROM yahoo_scheduler_state").get().last_calendar_version,
    db.prepare("SELECT version FROM yahoo_market_sessions").get().version,
  );
  calls = [];
  now += 86400000;
  assert.equal((await schedule(manifest, opts)).exitCode, 0);
  assert.deepEqual(calls, ["universe:US", "universe:US"]);
});
test("failed authentication with analytics retries acquisition on the original id", async () => {
  const runtime = resolve(tmp, "runtime");
  writeFileSync(
    runtime,
    `#!/bin/sh
 if [ "$3" = build ];then exit 1;fi
 echo '{"state":"complete"}'
 `,
    { mode: 0o755 },
  );
  process.env.YAHOO_STOCK_MCP_PYTHON = runtime;
  const initial = await execute(
    { ...analytics, symbols: ["AAPL"] },
    {
      transport: {
        ...transport,
        async capture() {
          throw Error("authentication unavailable");
        },
      },
    },
  );
  assert.equal(initial.exitCode, 1);
  assert.equal(
    db.prepare("SELECT terminal FROM yahoo_tasks WHERE run_id=?").get(initial.id).terminal,
    "transport-rejected",
  );
  const resumed = await execute({ resume: initial.id }, { transport });
  assert.equal(resumed.id, initial.id);
  assert.deepEqual(calls, ["symbol:AAPL"]);
  assert.equal(resumed.report?.status, "success");
});
test("learning a past close during initial refresh does not immediately repeat quotes", async () => {
  const {schedule}=await import("../src/services/yahoo-command.js");
  const options={maxRequests:6,now:()=>Date.parse("2026-12-25T02:00:00Z"), transport:{
    ...transport, async capture(task:YahooTask){
      const result=await transport.capture(task);
      if(task.variant!=="time")return result;
      const bodyText=JSON.stringify({finance:{marketTimes:[{marketTime:[{id:"us",open:"2026-12-24T14:30:00Z",close:"2026-12-24T18:00:00Z"}]}]}});
      return {...result,bodyText,byteLength:bodyText.length,digest:createHash("sha256").update(bodyText).digest("hex")};
    }
  }};
  const manifest={symbols:["AAPL"],regions:["US"],datasets:["quote"],includeDiscovery:false};
  assert.equal((await schedule(manifest,options)).exitCode,0);
  calls=[];
  const next=await schedule(manifest,options);
  assert.deepEqual(calls,[]);
  assert.equal(next.retryAt,"2026-12-26T02:00:00.000Z");
});

function respondingWith(payload: (task: YahooTask) => unknown) {
  return {
    async capture(task: YahooTask) {
      const capture = await transport.capture(task);
      const bodyText = JSON.stringify(payload(task));
      return { ...capture, bodyText, byteLength: Buffer.byteLength(bodyText),
        digest: createHash("sha256").update(bodyText).digest("hex") };
    },
  };
}

test("a contract for another security fails collection and standard replay without writing any legs", async () => {
  const expiration = 1704153600;
  const result = await execute({
    symbols: ["AAPL"], datasets: ["options"], includeDiscovery: false, outputs: ["standard"],
  }, { transport: respondingWith(() => ({
    optionChain: { result: [{ underlyingSymbol: "AAPL", expirationDates: [expiration],
      options: [{ expirationDate: expiration, calls: [
        { contractSymbol: "AAPL240102C00010000", expiration, strike: 10 },
        { contractSymbol: "MSFT240102C00015000", expiration, strike: 15 },
      ], puts: [] }] }] },
  })) });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report?.tasks.failed, 1);
  assert.equal(result.parts.find(p => p.id === "project:" + result.id)?.status, "failed");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM options").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_captures").get().n, 1);
});

test("calendar preview leaves pagination unbounded when a full page can add another request", async () => {
  const manifest = { symbols: ["AAPL"], datasets: ["calendar"], includeDiscovery: false };
  const preview = await execute(manifest, { dryRun: true });
  const result = await execute(manifest, { maxRequests: 3, transport: respondingWith(task => ({
    finance: { result: [{ rows: Array.from({ length: task.request.body?.offset ? 1 : 50 }, (_, i) => [i]) }] },
  })) });
  assert.equal(result.report?.tasks.complete, 2);
  assert.equal(preview.knownRequests, 1);
  assert.equal((preview.estimation as any).dynamicUpperBound, null);
  assert.notEqual(preview.dynamicRequests, 0);
});

test("a failed close refresh retains the original run and only retries the rejected symbol after backoff", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  const open = "2026-12-24T14:30:00Z", close = "2026-12-24T18:00:00Z";
  let now = Date.parse(open);
  const manifest = { ...quotes, regions: ["US"] };
  const options = {
    maxRequests: 8, now: () => now,
    transport: respondingWith(t => t.variant === "time"
      ? { finance: { marketTimes: [{ marketTime: [{ id: "us", open, close }] }] } }
      : { quoteResponse: { result: [{ symbol: t.scopeKey.slice(7), regularMarketPrice: 42 }] } }),
  };
  assert.equal((await schedule(manifest, options)).exitCode, 0);
  now = Date.parse(close);
  const failed = await schedule(manifest, { ...options, transport: {
    async capture(task: YahooTask) {
      if (task.scopeKey === "symbol:MSFT") throw Error("authentication unavailable");
      return options.transport.capture(task);
    },
  } });
  assert.equal(failed.exitCode, 1);
  calls = [];
  const cooling = await schedule(manifest, options);
  assert.equal(cooling.id, failed.id);
  assert.equal(cooling.status, "paused");
  assert.equal(cooling.retryAt, new Date(now + 1000).toISOString());
  assert.deepEqual(calls, []);
  now += 1000;
  const renewed = await schedule(manifest, options);
  assert.equal(renewed.id, failed.id);
  assert.equal(renewed.exitCode, 0);
  assert.deepEqual(calls, ["symbol:MSFT"]);
  assert.equal(db.prepare("SELECT resume_id FROM yahoo_schedules").get().resume_id, null);
  assert.equal((await schedule(manifest, options)).status, "paused");
  assert.deepEqual(calls, ["symbol:MSFT"]);
});

test("a scheduled host cooldown does not block a sibling when its budget increases", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  const manifest = { ...quotes, regions: ["US"] };
  const now = () => Date.parse("2026-12-24T16:00:00Z");
  const paused = await schedule(manifest, { maxRequests: 1, now, transport: {
    async capture() {
      throw Object.assign(Error("Yahoo HTTP 429"), { host: "fc.yahoo.com", retryAfterMs: 60_000 });
    },
  } });
  assert.equal(paused.status, "paused");
  const resumed = await schedule(manifest, { maxRequests: 4, now, transport });
  assert.equal(resumed.id, paused.id);
  assert.ok(calls.some(key => key.startsWith("symbol:")));
  assert.equal(resumed.status, "paused");
});

const openTime = "2026-12-24T14:30:00Z", closeTime = "2026-12-24T18:00:00Z";
function nativeQuotes(now: () => number, quote: (symbol: string) => Response) {
  return new YahooCaptureTransport({
    now, sleep: async () => {},
    fetcher: async url => {
      const { hostname, pathname, searchParams } = new URL(url);
      if (hostname === "fc.yahoo.com") return new Response("cookie", { headers: { "set-cookie": "A=1" } });
      if (pathname === "/v1/test/getcrumb") return new Response("crumb");
      if (pathname === "/v6/finance/markettime") return Response.json({
        finance: { marketTimes: [{ marketTime: [{ id: "us", open: openTime, close: closeTime }] }] },
      });
      if (pathname !== "/v7/finance/quote") throw Error("unexpected route " + pathname);
      const symbol = searchParams.get("symbols")!;
      calls.push(symbol);
      return quote(symbol);
    },
  });
}

function quoteResponse(symbol: string) {
  return Response.json({ quoteResponse: { result: [{ symbol, regularMarketPrice: 42 }] } });
}

test("native close retries preserve repeated failures, spent budget and standard output on the original schedule", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  let clock = Date.parse(openTime);
  const now = () => clock;
  const manifest = { ...quotes, regions: ["US"], outputs: ["standard"] as ["standard"] };
  let offline = false;
  const options = { now, maxRequests: 9, transport: nativeQuotes(now, symbol => {
    if (offline && symbol === "MSFT") throw Error("offline");
    return quoteResponse(symbol);
  }) };
  const opened = await schedule(manifest, options);
  assert.equal(opened.exitCode, 0, JSON.stringify(opened.parts));
  calls = [];
  clock = Date.parse(closeTime);
  offline = true;
  const failed = await schedule(manifest, options);
  assert.equal(failed.exitCode, 1);
  assert.deepEqual(calls.sort(), ["AAPL", "MSFT", "MSFT", "MSFT"]);
  const scheduleRow = () => db.prepare("SELECT resume_id,next_at FROM yahoo_schedules").get();
  assert.equal(scheduleRow().resume_id, failed.id);
  assert.equal(scheduleRow().next_at, clock + 1000);
  const runId = failed.reports!.find(r => r.tasks.failed)!.runId;
  const evidence = () => db.prepare(`SELECT c.id,c.http_status,c.error,r.commit_index FROM yahoo_captures c
    JOIN yahoo_capture_refs r ON r.run_id=c.run_id AND r.capture_id=c.id
    WHERE c.run_id=? ORDER BY r.commit_index`).all(runId);
  const spent = () => db.prepare(`SELECT SUM(a.requests) n FROM yahoo_budget_attempts a
    JOIN yahoo_scope_results s ON s.run_id=a.run_id WHERE s.group_id=?`).get(failed.id).n;
  const first = evidence();
  assert.equal(first.length, 1);
  assert.equal(first[0].http_status, 0);
  assert.match(first[0].error, /network request failed/);
  assert.equal(spent(), 6);
  calls = [];
  assert.equal((await execute({ resume: failed.id }, options)).status, "paused");
  assert.deepEqual(calls, []);
  clock += 1000;
  const repeated = await schedule(manifest, options);
  assert.equal(repeated.id, failed.id);
  assert.equal(repeated.exitCode, 1);
  assert.deepEqual(calls, ["MSFT", "MSFT", "MSFT"]);
  assert.equal(scheduleRow().next_at, clock + 1000);
  assert.equal(spent(), 9);
  const errors = evidence();
  assert.deepEqual(errors[0], first[0]);
  assert.equal(errors.length, 2);
  assert.equal(errors[1].http_status, 0);
  calls = [];
  offline = false;
  clock += 60_000;
  assert.equal((await schedule(manifest, options)).status, "paused");
  assert.deepEqual(calls, []);
  const recovered = await schedule(manifest, { ...options, maxRequests: 10 });
  assert.equal(recovered.id, failed.id);
  assert.deepEqual(calls, ["MSFT"]);
  assert.equal(spent(), 10);
  assert.deepEqual(evidence().slice(0, 2), errors);
  assert.equal(evidence()[2].http_status, 200);
  assert.equal(recovered.exitCode, 0, JSON.stringify(recovered.parts));
  assert.equal(recovered.parts.find(p => p.id === "project:" + runId)?.status, "complete");
  assert.equal(scheduleRow().resume_id, null);
  assert.equal((await execute({ resume: failed.id }, options)).exitCode, 0);
  assert.equal((await schedule(manifest, options)).status, "paused");
  assert.deepEqual(calls, ["MSFT"]);
});

test("explicit resume after native 503 exhaustion stops at a subsequent permanent rejection", async () => {
  const now = () => Date.parse(closeTime);
  let status = 503;
  const options = { now, transport: nativeQuotes(now, () => new Response(null, { status })) };
  const failed = await execute({ ...quotes, symbols: ["MSFT"] }, options);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.report?.requestsUsed, 5);
  status = 409;
  const retry = await execute({ resume: failed.id }, options);
  assert.equal(retry.report?.requestsUsed, 6);
  assert.equal(retry.exitCode, 1);
  assert.equal((await execute({ resume: failed.id }, options)).report?.requestsUsed, 6);
  assert.deepEqual(db.prepare("SELECT http_status FROM yahoo_captures ORDER BY rowid").all()
    .map((r: any) => r.http_status), [0, 409]);
});

test("scheduled native failures keep backoff across a budget pause and a failed explicit retry", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  let clock = Date.parse(openTime);
  const now = () => clock;
  const manifest = { symbols: ["MSFT"], regions: ["US"], datasets: ["quote", "options"], includeDiscovery: false };
  const options = { now, maxRequests: 6, transport: nativeQuotes(now, () => { throw Error("offline"); }) };
  // Cookie, crumb, three quote attempts and market time leave the option task pending.
  const failed = await schedule(manifest, options);
  assert.equal(failed.status, "failed");
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.resumeId, failed.id);
  assert.equal(failed.reports?.find(r => r.tasks.failed)?.tasks.pending, 1);
  assert.equal(failed.retryAt, new Date(clock + 1000).toISOString());
  options.maxRequests = 9;
  assert.equal((await schedule(manifest, options)).status, "paused");
  assert.equal(options.transport.requestsUsed, 6);
  clock += 1000;
  const repeated = await execute({ resume: failed.id }, options);
  assert.equal(options.transport.requestsUsed, 9);
  assert.equal(repeated.reports?.find(r => r.tasks.failed)?.retryAt, new Date(clock + 1000).toISOString());
  await schedule(manifest, { ...options, maxRequests: 12 });
  assert.equal(options.transport.requestsUsed, 9);
});

test("native transport exhaustion on a dated option retries that expiry without replaying the root", async () => {
  const expiration = 1704153600;
  const now = () => Date.parse("2024-01-01T00:00:00Z");
  let offline = true;
  const transport = new YahooCaptureTransport({
    now, sleep: async () => {},
    fetcher: async url => {
      const { hostname, pathname, searchParams } = new URL(url);
      if (hostname === "fc.yahoo.com") return new Response("cookie", { headers: { "set-cookie": "A=1" } });
      if (pathname === "/v1/test/getcrumb") return new Response("crumb");
      const date = searchParams.get("date");
      calls.push(date ?? "root");
      if (date && offline) throw Error("offline");
      return Response.json({ optionChain: { result: [{ underlyingSymbol: "AAPL", expirationDates: [expiration],
        options: date ? [{ expirationDate: expiration, puts: [], calls: [
          { contractSymbol: "AAPL240102C00010000", expiration, strike: 10, lastPrice: 7 },
        ] }] : [] }] } });
    },
  });
  const result = await execute({ symbols: ["AAPL"], datasets: ["options"], includeDiscovery: false }, { now, transport });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(calls, ["root", "1704153600", "1704153600", "1704153600"]);
  offline = false;
  calls = [];
  const recovered = await execute({ resume: result.id }, { now, transport });
  assert.deepEqual(calls, ["1704153600"]);
  assert.equal(recovered.exitCode, 0);
});
