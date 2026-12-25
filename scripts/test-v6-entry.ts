import "./offline-providers.js";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getGlobalDispatcher, MockAgent, Response, setGlobalDispatcher } from "undici";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { execute } from "../src/services/yahoo-command.js";
import { probe } from "../src/services/yahoo-probe.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";

const sandbox = mkdtempSync(resolve(tmpdir(), "yahoo-v6-probe-"));
const previousPath = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
const probeDb = resolve(sandbox, "absent.db");
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = probeDb;
after(() => {
  if (previousPath === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previousPath;
  rmSync(sandbox, { recursive: true, force: true });
});

test("same_manifest_same_contract", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-entry-"));
  const previousDb = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  const previousPython = process.env.YAHOO_STOCK_MCP_PYTHON;
  try {
    const dryDb = resolve(tmp, "dry.db");
    process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dryDb;
    const plan = await execute({ symbols: ["AAPL"], includeDiscovery: false }, { dryRun: true });
    assert.equal(plan.exitCode, 0);
    assert.equal(plan.parts.length, 0);
    assert.equal(existsSync(dryDb), false);
    assert.ok(Array.isArray(plan.scopes));

    const agent = new MockAgent();
    agent.disableNetConnect();
    const previous = getGlobalDispatcher();
    setGlobalDispatcher(agent);
    try {
      agent.get("https://query1.finance.yahoo.com")
        .intercept({ path: /^\/v6\/finance\/quote\/marketSummary\?/ }).reply(403, "denied");
      const result = await probe(" us ", { maxRequests: 1 });
      assert.equal(result.status, "limited");
      assert.equal(result.market, "US");
      assert.deepEqual(result.checks.map(check => check.status), [403]);
      assert.equal(result.requestsUsed, 1);
      assert.equal(result.bytes, 6);
      assert.equal(result.businessWrites, 0);
      assert.equal(existsSync(dryDb), false);
    } finally {
      setGlobalDispatcher(previous);
      await agent.close();
    }
    const restricted = await probe("US", {
      transport: { capture: async () => { throw new Error("yahoo: crumb HTTP 403"); } } as any,
      maxRequests: 1,
    });
    assert.equal(restricted.status, "limited");
    assert.equal(restricted.requestsUsed, 1);
    assert.equal(restricted.businessWrites, 0);

    const dbPath = resolve(tmp, "analytics.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    conn.close();
    process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
    process.env.YAHOO_STOCK_MCP_PYTHON = resolve(tmp, "missing-python");
    let httpCount = 0;
    const unavailable = await execute({
      symbols: ["AAPL"], includeDiscovery: false, outputs: ["analytics"], maxRequests: 1,
    }, {
      transport: { capture: async () => { httpCount++; throw new Error("network must not run"); } } as any,
    });
    assert.equal(unavailable.exitCode, 1);
    assert.equal(httpCount, 0);
    const check = openDatabase(dbPath);
    assert.equal(Number((check.db.prepare("SELECT COUNT(*) c FROM yahoo_runs").get() as any).c), 0);
    check.close();
  } finally {
    if (previousDb === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previousDb;
    if (previousPython === undefined) delete process.env.YAHOO_STOCK_MCP_PYTHON;
    else process.env.YAHOO_STOCK_MCP_PYTHON = previousPython;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("combined_scopes_return_independent_results", async () => {
  const { closeStorageBackend } = await import("../src/storage/sqlite.js");
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-scope-exec-"));
  const previousDb = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  try {
    const dbPath = resolve(tmp, "scopes.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    conn.close();
    process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
    let validQuote = false;
    let sequence = 0;
    const transport = {
      capture: async (task: any) => {
        const body = JSON.stringify(task.dataset === "market"
          ? { marketSummaryResponse: { result: [{ symbol: "^DJI", regularMarketPrice: 42 }] } }
          : { quoteResponse: { result: [{ symbol: "AAPL", quoteType: "EQUITY", regularMarketPrice: validQuote ? 42 : null }] } });
        return {
          id: `cap-${task.taskKey.slice(0, 8)}-${++sequence}`,
          taskKey: task.taskKey, dataset: task.dataset, scopeKey: task.scopeKey, variant: task.variant,
          method: task.request.method, host: task.request.host, path: task.request.path, query: task.request.query ?? {},
          body: task.request.body ?? null, fetchedAt: new Date().toISOString(), status: 200,
          contentType: "application/json", byteLength: Buffer.byteLength(body), digest: "fixture", bodyText: body,
          redactedPaths: [], leaves: [], dynamic: false, error: null,
        };
      },
    } as any;
    const manifest = { symbols: ["AAPL"], regions: ["US"], includeDiscovery: false, maxRequests: 2 };
    const result = await execute(manifest, { transport });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.parts.map(part => part.status).sort(), ["failed", "paused"]);
    assert.equal(result.parts.length, 2);
    assert.ok(result.id);
    assert.equal(new Set(result.parts.map((part) => part.id)).size, 2);
    validQuote = true;
    const paused = await execute(manifest, { transport });
    assert.equal(paused.exitCode, 2);
    assert.ok(paused.parts.every(part => part.status === "paused"));
  } finally {
    await closeStorageBackend();
    if (previousDb === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previousDb;
    rmSync(tmp, { recursive: true, force: true });
  }
});

const now = () => Date.UTC(2026, 11, 23);
const revenue = {
  meta: { symbol: ["AAPL"], type: ["EQT07_12M"] },
  EQT07_12M: [{ asOfDate: "2025-09-27", periodType: "12M", currencyCode: "USD", restatedValue: { raw: 415000 } }],
};
const shares = {
  meta: { symbol: ["AAPL"], type: ["shares_out"] },
  timestamp: [1700000000], shares_out: [15000000000],
};
const sample = {
  marketSummary: { marketSummaryResponse: { result: [{ symbol: "^GSPC", regularMarketPrice: { raw: 6000 } }] } },
  markettime: { finance: { marketTimes: [{ marketTime: [{ id: "us", open: "2026-12-22T09:30:00-05:00", close: "2026-12-22T16:00:00-05:00" }] }] } },
  saved: { finance: { result: [{ quotes: [{ symbol: "AAPL", regularMarketPrice: 220 }] }] } },
  quoteSummary: { quoteSummary: { result: [{ price: { symbol: "AAPL", regularMarketPrice: 220 } }] } },
  chart: { chart: { result: [{
    meta: { symbol: "AAPL", dataGranularity: "1d", range: "5d" },
    timestamp: [now() / 1000 - 86400], indicators: { quote: [{ close: [220] }] },
  }] } },
  timeseries: { timeseries: { result: [revenue, shares] } },
};

function fixture(overrides: Partial<Record<keyof typeof sample, unknown>> = {}, retry = false) {
  const bodies = { ...sample, ...overrides };
  const requests: string[] = [];
  const transport = new YahooCaptureTransport({
    now, sleep: async () => {},
    fetcher: async (url) => {
      const path = new URL(url).pathname;
      requests.push(path);
      if (retry && requests.length === 1) return new Response("", { status: 503 });
      if (path === "/") return new Response("", { headers: { "set-cookie": "sample=1" } });
      if (path === "/v1/test/getcrumb") return new Response("mock-crumb");
      const key = Object.keys(bodies).find(k => path.split("/").includes(k)) as keyof typeof sample;
      return Response.json(bodies[key]);
    },
  });
  return { transport, requests };
}

test("probe verifies six controls and counts auth requests and captured bytes", async () => {
  const { transport, requests } = fixture();
  const result = await probe("US", { transport, now, maxRequests: 8 });
  assert.equal(result.status, "complete", JSON.stringify(result.diagnostics));
  assert.equal(result.checks.length, 6);
  assert.equal(result.requestsUsed, 8);
  assert.equal(requests.length, 8);
  assert.equal(result.bytes, Object.values(sample).reduce((n, body) => n + Buffer.byteLength(JSON.stringify(body)), 0));
  assert.match(JSON.stringify(result.checks), /EQT07_12M/);
  assert.match(JSON.stringify(result.checks), /shares_out/);
  assert.doesNotMatch(JSON.stringify(result), /mock-crumb/);
});

test("probe charges cookie, crumb and retries before another HTTP attempt", async () => {
  for (const [maxRequests, retry] of [[3, false], [4, false], [1, true]] as const) {
    const { transport, requests } = fixture({}, retry);
    const result = await probe("US", { transport, now, maxRequests });
    assert.equal(requests.length, maxRequests);
    assert.equal(result.requestsUsed, maxRequests);
    assert.equal(result.status, "limited");
    assert.match(result.diagnostics.join(" "), /budget/i);
  }
});

test("a rate-limited capture counts once and diagnostics never echo credentials", async () => {
  const transport = new YahooCaptureTransport();
  transport.capture = async () => { throw new Error("Yahoo HTTP 429 for /?crumb=private"); };
  const result = await probe("US", { transport, maxRequests: 3 });
  assert.equal(result.requestsUsed, 1);
  assert.equal(result.status, "limited");
  assert.equal(result.checks[0].status, 429);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("a denied group reservation stops before the next authentication request", async () => {
  const { transport, requests } = fixture();
  let reservations = 0;
  const result = await probe("US", {
    now, transport,
    onAttempt: () => {
      if (reservations === 3) throw new Error("YAHOO_REQUEST_BUDGET_EXHAUSTED");
      reservations++;
    },
  });
  assert.equal(result.status, "limited");
  assert.equal(requests.length, 3);
  assert.equal(result.requestsUsed, 3);
});

test("a later budget limit cannot hide invalid business data", async () => {
  const { transport } = fixture({ marketSummary: { finance: { result: [], error: null } } });
  const result = await probe("US", { transport, maxRequests: 1 });
  assert.equal(result.status, "failed");
  assert.match(result.diagnostics.join(" "), /market-summary/);
});

test("probe stops on byte exhaustion, cancellation and zero time budget", async () => {
  const firstBytes = Buffer.byteLength(JSON.stringify(sample.marketSummary));
  for (const [limits, expected] of [
    [{ maxBytes: firstBytes }, 1], [{ maxBytes: 1 }, 1], [{ maxBytes: 0 }, 0],
    [{ timeBudgetMs: 0 }, 0], [{ signal: AbortSignal.abort() }, 0],
  ] as const) {
    const { transport, requests } = fixture();
    const result = await probe("US", { transport, now, ...limits });
    assert.equal(requests.length, expected);
    assert.equal(result.bytes, expected * firstBytes);
    assert.equal(result.status, "limited");
  }
});

test("HTTP 200 with only metadata, wrong identity or a missing known value fails its control", async () => {
  for (const [variant, override, reason] of [
    ["market-summary", { marketSummary: { marketSummaryResponse: { result: [{ symbol: "^GSPC" }] } } }],
    ["market-time", { markettime: { finance: { marketTimes: [{ id: "us" }] } } }],
    ["market-time", { markettime: { finance: { marketTimes: [{ id: "jp", open: "2026-12-22T00:00Z", close: "2026-12-22T06:00Z" }] } } }],
    ["screener-day-gainers", { saved: { finance: { result: [{ total: 100, quotes: [] }] } } }],
    ["template-aapl", { quoteSummary: { quoteSummary: { result: [{ price: { symbol: "MSFT", regularMarketPrice: 220 } }] } } }],
    ["chart-window-aapl", { chart: { chart: { result: [{ meta: { symbol: "AAPL", regularMarketPrice: 220 } }] } } }],
    ["chart-window-aapl", { chart: { chart: { result: [{ ...sample.chart.chart.result[0], timestamp: [1700000000] }] } } }],
    ["known-value-aapl", { timeseries: { timeseries: { result: [{ meta: revenue.meta }, shares] } } }, "EQT07_12M"],
    ["known-value-aapl", { timeseries: { timeseries: { result: [revenue, { ...shares, shares_out: [null] }] } } }, "shares_out"],
    ["known-value-aapl", { timeseries: { timeseries: { result: [revenue, { ...shares, meta: { ...shares.meta, symbol: ["MSFT"] } }] } } }, "shares_out"],
  ] as const) {
    const { transport } = fixture(override);
    const result = await probe("US", { now, transport });
    assert.equal(result.status, "failed", variant);
    assert.ok(result.diagnostics.some(d => d.includes(variant) && (!reason || d.includes(reason))), variant);
  }
});

test("dedicated CLI and MCP probes stop at HTTP 429 without creating a business database", async () => {
  const env = { YAHOO_STOCK_MCP_SQLITE_PATH: probeDb, YAHOO_STOCK_MCP_PROXY_URL: "", YAHOO_STOCK_MCP_REQUEST_DELAY_MS: "0" };
  const preload = "data:text/javascript," + encodeURIComponent(`
    import { createRequire } from "node:module";
    createRequire(process.cwd() + "/package.json")("undici").fetch = async () => new Response("", { status: 429 });
  `);
  const args = ["--import", preload, "--import", "tsx", "src/cli.ts"];
  const client = new Client({ name: "probe-test", version: "1.0" });
  try {
    const cli = spawnSync(process.execPath, [...args, "probe", "--market", "US"], {
      env: { ...process.env, ...env }, encoding: "utf8", timeout: 15000,
    });
    assert.equal(cli.status, 2, cli.stderr);
    const output = JSON.parse(cli.stdout);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [...args, "server"], env }));
    const reply = await client.callTool({ name: "probe_yahoo", arguments: { market: "US" } });
    assert.ok(!reply.isError, JSON.stringify(reply));
    for (const result of [output, JSON.parse((reply.content as { text: string }[])[0].text)]) {
      assert.equal(result.status, "limited");
      assert.equal(result.requestsUsed, 1);
      assert.equal(result.businessWrites, 0);
      assert.match(result.diagnostics.join(" "), /429/);
    }
    assert.equal(existsSync(probeDb), false);
  } finally {
    await client.close();
  }
});

const queryHost = "query1.finance.yahoo.com";
const crumbHost = "query2.finance.yahoo.com";
const cookieHost = "fc.yahoo.com";

test("native beforeRequest and HTTP 429 identify each sending host, including authentication", async () => {
  const { probeTasksForMarket } = await import("../src/providers/yahoo-catalog.js");
  const screener = probeTasksForMarket("US")[2];
  for (const denied of [cookieHost, crumbHost, queryHost]) {
    const attempts: string[] = [];
    const transport = new YahooCaptureTransport({
      now, fetcher: async url => {
        const host = new URL(url).hostname;
        if (host === denied) return new Response("secret", { status: 429, headers: { "retry-after": "3" } });
        return host === cookieHost
          ? new Response("", { headers: { "set-cookie": "secret=1" } }) : new Response("secret-crumb");
      },
    });
    transport.beforeRequest = host => { attempts.push(host); };
    await assert.rejects(transport.capture(screener), (error: any) => {
      assert.equal(error.host, denied);
      assert.equal(error.retryAfterMs, 3000);
      assert.doesNotMatch(String(error) + JSON.stringify(error), /secret/);
      return true;
    });
    const hosts = [cookieHost, crumbHost, queryHost];
    assert.deepEqual(attempts, hosts.slice(0, hosts.indexOf(denied) + 1));
    assert.equal(transport.requestsUsed, attempts.length);
  }
});

test("probe bills every redirect, retry, cookie and crumb and preserves the successful prefix", async () => {
  const attempts: string[] = [];
  const cooldowns: Array<[string,number]> = [];
  let count = 0;
  const transport = new YahooCaptureTransport({
    now, sleep: async () => {},
    fetcher: async url => {
      count++;
      if (count === 1) return new Response(null, {status: 307, headers: {location: "/v6/finance/quote/marketSummary"}});
      if (count === 2) return new Response("", {status: 503});
      const path = new URL(url).pathname;
      if (path.endsWith("/marketSummary")) return Response.json(sample.marketSummary);
      if (path.endsWith("/markettime")) return Response.json(sample.markettime);
      if (path === "/") return new Response("", {headers: {"set-cookie":"sample=1"}});
      return new Response("", {status:429,headers:{"retry-after":new Date(now()+90000).toUTCString()}});
    },
  });
  const result = await probe("US", {
    now, transport, onAttempt: host => { attempts.push(host); },
    onThrottle: (host,retryAt) => { cooldowns.push([host,retryAt]); },
  });
  assert.deepEqual(attempts,[queryHost,queryHost,queryHost,queryHost,cookieHost,crumbHost]);
  assert.equal(result.requestsUsed,count);
  assert.deepEqual(cooldowns,[[crumbHost,now()+90000]]);
  assert.equal(result.checks.at(-1)?.host,crumbHost);
  assert.equal(result.status,"limited");
  assert.equal(result.completedPrefix,2);
});

test("a shared host cooldown blocks another market before dispatch without a second charge or extension", async () => {
  const cooldowns = new Map<string,number>();
  const attempts: string[] = [];
  let throttles = 0;
  let sends = 0;
  let clock = now();
  const options = {
    now: () => clock,
    onAttempt(host:string) {
      const due = cooldowns.get(host) ?? 0;
      if (due > clock) throw Object.assign(new Error("YAHOO_HOST_COOLDOWN"), {retryAfterMs:due-clock});
      attempts.push(host);
    },
    onThrottle(host:string,retryAt:number) { throttles++; cooldowns.set(host,retryAt); },
    transport: new YahooCaptureTransport({
      now: () => clock,
      fetcher: async () => {
        sends++;
        return sends === 1 ? new Response("",{status:429,headers:{"retry-after":"2"}}) : Response.json(sample.marketSummary);
      },
    }),
  };
  const original = await probe("US", options);
  assert.equal(original.status,"limited");
  const blocked = await probe("HK", options);
  assert.equal(blocked.status,"limited");
  assert.equal(blocked.requestsUsed,0);
  assert.equal(blocked.completedPrefix,0);
  assert.equal(sends,1);
  assert.equal(throttles,1);
  assert.deepEqual(attempts,[queryHost]);
  clock += 2000;
  const next = await probe("JP",{...options,maxRequests:1});
  assert.equal(next.completedPrefix,1);
  assert.equal(sends,2);
});

test("a cookie cooldown leaves unauthenticated controls available and preserves a resumable checkpoint", async () => {
  const {transport,requests} = fixture();
  const prior = () => {};
  transport.beforeRequest = prior;
  const stopped = await probe("US", {now,transport,onAttempt:host => {
    if (host===cookieHost) throw new Error("YAHOO_HOST_COOLDOWN");
  }});
  assert.equal(stopped.requestsUsed,2);
  assert.equal(stopped.completedPrefix,2);
  assert.equal(stopped.status,"limited");
  assert.equal(transport.beforeRequest,prior);
  assert.equal(transport.signal,undefined);
  const resumed = await probe("US", {now,transport,startIndex:stopped.completedPrefix});
  assert.equal(resumed.status,"complete");
  assert.equal(resumed.completedPrefix,6);
  assert.equal(resumed.requestsUsed,6);
  assert.equal(resumed.checks[0].variant,"screener-day-gainers");
  assert.equal(requests.length,8);
  assert.equal(requests.filter(path=>path.includes("marketSummary")).length,1);
  const done = await probe("US",{now,transport,startIndex:6,maxRequests:0});
  assert.deepEqual([done.status,done.completedPrefix,done.requestsUsed,done.checks.length],["complete",6,0,0]);
});

test("probe prefix does not jump over a failed control or an incomplete capture", async () => {
  const broken = fixture({markettime:{finance:{marketTimes:[]}}});
  const partial = await probe("US",{now,transport:broken.transport});
  assert.equal(partial.status,"failed");
  assert.equal(partial.checks.at(-1)?.outcome,"complete");
  assert.equal(partial.completedPrefix,1);
  const {transport,requests} = fixture();
  const auth = await probe("US",{now,transport,startIndex:2,maxRequests:1});
  assert.deepEqual([auth.completedPrefix,auth.requestsUsed,requests],[2,1,["/"]]);
  const over = await probe("US",{now,transport,startIndex:4,maxBytes:1});
  assert.equal(over.completedPrefix,4);
  for (const startIndex of [-1,1.5,7,NaN]) {
    await assert.rejects(probe("US",{now,transport,startIndex}),/startIndex/);
  }
});

test("capture-only 429 fallbacks are charged once and use only sanitized host metadata",async()=>{
  for (const [host,expected] of [[crumbHost,crumbHost],["https://bad/?crumb=secret",queryHost]]) {
    const events: Array<[string,number]> = [];
    const result=await probe("HK",{now,startIndex:1,
      transport:{capture:async()=>{throw Object.assign(new Error("Yahoo HTTP 429 crumb=secret"), {host,retryAfterMs:500});}},
      onThrottle:(name,when)=>{events.push([name,when]);},
    });
    assert.deepEqual(events,[[expected,now()+500]]);
    assert.equal(result.completedPrefix,1);
    assert.equal(result.checks[0].host,expected);
    assert.equal(result.requestsUsed,1);
    assert.doesNotMatch(JSON.stringify(result),/secret/);
  }
});
