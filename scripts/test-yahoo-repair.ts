import { Response } from "undici";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildCatalogTasks, chartWindows, CATALOG_VERSION } from "../src/providers/yahoo-catalog.js";
import { makeTask, type YahooTask } from "../src/providers/yahoo-contracts.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { runYahooFull, resumeYahooFull, validateManifest } from "../src/services/yahoo-full.service.js";
import { createYahooRun, listYahooTasks } from "../src/storage/yahoo-full.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend } from "../src/storage/sqlite.js";
import { businessAudit, revenuePeriod } from "./yahoo-verifier-business.js";

const dir = mkdtempSync(join(tmpdir(), "yahoo-repair-test-"));
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = join(dir, "test.db");
const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
applySqliteMigrations(conn);
conn.close();
process.on("exit", () => {
  closeStorageBackend();
  rmSync(dir, { recursive: true, force: true });
});
const now = Date.UTC(2026, 11, 24);
const catalog = buildCatalogTasks({ symbols: ["AAPL"], regions: ["US"] }, now);
const task = (dataset: string) => catalog.find((t) => t.dataset === dataset)!;
const custom = catalog.find((t) => t.dataset === "screener" && t.request.method === "POST")!;
const regionalRule = {
  quoteType: "EQUITY", sortField: "ticker", sortType: "DESC",
  query: { operator: "and", operands: [{ operator: "eq", operands: ["region", "us"] }] },
};
const regionalEquity = (symbol: string) => ({ symbol, region: "US", exchange: "NMS", quoteType: "EQUITY" });
const series = (type: string) =>
  makeTask({ ...task("statements"), request: { ...task("statements").request, query: { type } } });
const transport = (cb: (url: URL, body: any) => any) =>
  new YahooCaptureTransport({
    sleep: async () => {},
    fetcher: async (url, init) => {
      const u = new URL(url);
      if (u.host === "fc.yahoo.com") return new Response("", { headers: { "set-cookie": "A=1" } });
      if (u.pathname.endsWith("getcrumb")) return new Response("fixture");
      const answer = await cb(u, init?.body && JSON.parse(String(init.body)));
      return answer instanceof Response ? answer : Response.json(answer);
    },
  });
async function run(
  tasks: YahooTask[],
  cb: Parameters<typeof transport>[0],
  manifest: any = { symbols: ["AAPL"], includeDiscovery: false },
) {
  const r = await createYahooRun({ manifest, catalogVersion: CATALOG_VERSION, tasks });
  return resumeYahooFull(r.id, { transport: transport(cb), now: () => now });
}
test("manifest scopes and lookback", () => {
  const all = buildCatalogTasks(
    validateManifest({ queries: ["Apple"], industries: ["semiconductors"], screens: ["my_screen"] }),
  );
  assert.ok(all.some((t) => t.request.query?.q === "Apple"));
  assert.ok(all.some((t) => t.request.path.endsWith("/industries/semiconductors")));
  assert.ok(all.some((t) => t.request.query?.scrIds === "my_screen"));
  for (const [interval, days] of [
    ["1m", 30],
    ["5m", 60],
    ["1h", 730],
  ] as const) {
    assert.equal(chartWindows(interval, now).at(-1)?.start, now / 1000 - days * 86400);
  }
});
test("429 retains work and retry deadline", async () => {
  const r = await run([task("search")], () => new Response("slow", { status: 429, headers: { "Retry-After": "120" } }));
  assert.equal(r.status, "paused");
  assert.equal(r.tasks.pending, 1);
  const later = await resumeYahooFull(r.runId, {
    now: () => now + 1000,
    transport: transport(() => {
      throw Error("too early");
    }),
  });
  assert.equal(later.requestsUsed, r.requestsUsed);
  const { sqliteDatabase } = await import("../src/storage/sqlite.js");
  (await sqliteDatabase()).prepare("DELETE FROM yahoo_host_retry_at").run();
});
test("cookie and crumb consume the last two slots without losing quote", async () => {
  const r = await run([task("quote")], () => ({}), { symbols: ["AAPL"], maxRequests: 2 });
  assert.equal(r.tasks.pending, 1);
  const after = await resumeYahooFull(r.runId, {
    maxRequests: 10,
    transport: transport(() => ({ quoteResponse: { result: [{ symbol: "AAPL", regularMarketPrice: 1 }] } })),
  });
  assert.equal(after.status, "success");
});
test("reject empty, wrong expiry and missing revenue", async () => {
  const r = await run([task("quote"), task("options"), task("summary"), series("EQT07_12M,EQT07_3M")], (u) => {
    if (u.pathname.includes("options"))
      return {
        optionChain: {
          result: [
            {
              underlyingSymbol: "AAPL",
              expirationDates: [10, 20],
              options: [
                { expirationDate: 10, calls: [{ contractSymbol: "AAPL700101C00042000", expiration: 10, strike: 42 }], puts: [] },
              ],
            },
          ],
        },
      };
    if (u.pathname.endsWith("quote"))
      return { quoteResponse: { result: [{ symbol: "AAPL", regularMarketPrice: 1, quoteType: "EQUITY" }] } };
    if (u.pathname.includes("timeseries"))
      return { timeseries: { result: [{ meta: { type: ["EQT07_12M"], symbol: ["AAPL"] } }] } };
    return { ok: true };
  });
  const rows = await listYahooTasks(r.runId);
  assert.equal(rows.find((t) => t.variant === "expiry:20")?.status, "failed");
  assert.equal(rows.find((t) => t.dataset === "summary")?.status, "failed");
  assert.ok(rows.some((t) => t.dataset === "statements" && t.status === "failed"));
  assert.ok(rows.some((t) => t.request.query?.type === "EQT07_3M"));
});
test("short pages use actual rows not requested count, clamped repeats fail closed", async () => {
  for (const repeat of [false, true]) {
    const r = await run([custom], (_, body) => ({
      finance: {
        result: [
          {
            total: 2,
            start: repeat ? 0 : body.offset,
            rawCriteria: regionalRule,
            snapshotId: "short-pages",
            quotes: [{ ...regionalEquity(repeat ? "A" : body.offset ? "AAPL" : "MSFT"), price: body.offset }],
          },
        ],
      },
    }));
    assert.ok(r.requestsUsed >= 4);
    if (repeat) assert.ok(r.tasks.failed);
    else assert.equal(r.status, "success");
  }
});
test("partition includes missing-cap and checks the distinct union", async () => {
  const r = await run([custom], (_, body) => ({
    finance: {
      result: [{ total: body.query.operands.length === 1 ? 20011 : 1, start: 0, quotes: [{ symbol: "duplicate" }] }],
    },
  }));
  const rows = await listYahooTasks(r.runId);
  assert.ok(rows.some((t) => JSON.stringify(t.request.body).includes("must_not")));
  assert.ok(r.tasks.failed);
});
test("search grows by 20 and stops on duplicate ids despite timestamps", async () => {
  let i = 0;
  const r = await run(
    [task("search")],
    (u) => ({ news: [{ uuid: "a" }, { uuid: Number(u.searchParams.get("newsCount")) > 50 ? "b" : "a" }], time: i++ }),
    { queries: ["x"], maxRequests: 12 },
  );
  const rows = await listYahooTasks(r.runId);
  assert.ok(rows.some((t) => Number(t.request.query?.newsCount) === 70));
  assert.ok(rows.some((t) => Number(t.request.query?.newsCount) === 90));
  assert.ok(r.requestsUsed < 12);
});
test("discovery disabled and scoped per symbol", async () => {
  const result = await run([task("search")], () => ({
    quotes: [{ symbol: "AAPL", link: "https://query1.finance.yahoo.com/v1/finance/test" }],
  }));
  assert.ok(!result.datasets.includes("dynamic"));
  const seeds = buildCatalogTasks({ symbols: ["AAPL", "MSFT"] }).filter((t) => t.variant === "seed:4");
  const enabled = await run(
    seeds,
    (u) =>
      u.host === "finance.yahoo.com" ? new Response("https://query1.finance.yahoo.com/v7/finance/quote") : { value: 1 },
    { symbols: ["AAPL", "MSFT"] },
  );
  const dyn = (await listYahooTasks(enabled.runId)).filter((t) => t.dataset === "dynamic");
  assert.deepEqual(
    dyn.map((t) => [t.scopeKey, t.request.query?.symbols]),
    [
      ["symbol:AAPL", "AAPL"],
      ["symbol:MSFT", "MSFT"],
    ],
  );
});
test("retention retry keeps original right edge and records older trading session", async () => {
  const oldest = catalog.filter((t) => t.variant.startsWith("1m:extended:")).at(-1)!;
  const attempts: URL[] = [];
  const r = await run([oldest], (u) => {
    attempts.push(u);
    if (attempts.length === 1)
      return Response.json({ chart: { error: { description: "within the last 30 days." } } }, { status: 422 });
    return {
      chart: {
        result: [
          {
            meta: { symbol: "AAPL", dataGranularity: "1m" },
            timestamp: [Number(u.searchParams.get("period1")) + 60],
            indicators: { quote: [{ close: [1] }] },
          },
        ],
      },
    };
  });
  assert.equal(r.status, "success");
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].searchParams.get("period2"), attempts[1].searchParams.get("period2"));
  assert.ok(Number(attempts[1].searchParams.get("period1")) < now / 1000 - 29 * 86400);
});
test("task persistence does not disclose secret query or JSON request body", async () => {
  const tagged = makeTask({
    ...custom,
    request: {
      ...custom.request,
      query: { token: "SENSITIVE_MARKER" },
      body: { nested: { accessToken: "SENSITIVE_MARKER" } },
    },
  });
  const { id } = await createYahooRun({
    manifest: { regions: ["US"] },
    catalogVersion: CATALOG_VERSION,
    tasks: [tagged],
  });
  assert.doesNotMatch(JSON.stringify(await listYahooTasks(id)), /SENSITIVE_MARKER/);
});
test("deadline interrupts an in-flight operation and resume preserves the task", async () => {
  const blocking = new YahooCaptureTransport({
    fetcher: async () => new Promise((resolve) => setTimeout(() => resolve(Response.json({})), 150)),
  });
  const r = await runYahooFull({ queries: ["example"] }, { transport: blocking, timeBudgetMs: 30 });
  assert.equal(r.status, "paused");
  assert.equal(r.tasks.pending, 1);
  const after = await resumeYahooFull(r.runId, { transport: transport(() => ({ news: [], quotes: [] })) });
  assert.equal(after.status, "limited");
  assert.equal(after.tasks.limited, 1);
});
test("an interrupted stream preserves the remaining window in the queue", async () => {
  const stream = buildCatalogTasks({ symbols: ["AAPL"], streamSeconds: 60 }).find((t) => t.dataset === "stream")!;
  const { id } = await createYahooRun({
    manifest: { symbols: ["AAPL"], streamSeconds: 60 },
    catalogVersion: CATALOG_VERSION,
    tasks: [stream],
  });
  const controller = new AbortController();
  const r = await resumeYahooFull(id, {
    signal: controller.signal,
    streamCapture: async (symbol, input) => {
      controller.abort();
      return {
        symbol,
        url: "wss://streamer.finance.yahoo.com/?version=2",
        requestedSeconds: input.seconds,
        startedAt: new Date(now).toISOString(),
        finishedAt: new Date(now + 18000).toISOString(),
        connected: true,
        gaps: [],
        errors: [],
        verified: false,
        frames: [],
        closeReason: "aborted",
      };
    },
  });
  assert.equal(r.status, "paused");
  assert.equal(r.tasks.pending, 1);
  assert.equal(r.captures, 1);
});
function revenueRow(key: string) {
  return {
    meta: { type: [key], symbol: ["AAPL"] },
    [key]: [{ asOfDate: "2025-12-31", currencyCode: "USD", periodType: key.split("_")[1], restatedValue: { raw: 1 } }],
  };
}
test("supplemental disclosures alone cannot satisfy revenue coverage", async () => {
  const keys = ["EQ2CG_12M", "EQ2CG_3M"];
  const r = await run([series(keys.join(","))], () => ({ timeseries: { result: keys.map(revenueRow) } }));
  assert.equal((await listYahooTasks(r.runId))[0].terminal, "missing-revenue");
});
test("current revenue can span two statement captures", async () => {
  const r = await run([series("EQT07_12M"), series("EQT07_3M")], u => ({
    timeseries: { result: [revenueRow(u.searchParams.get("type")!)] },
  }));
  assert.equal(r.status, "success");
});
test("a history backfill neither defers nor fills a missing current quarter", async () => {
  for (const latest of ["current:1", "series:1"]) {
    const r = await run([
      makeTask({ ...series("annualTotalRevenue"), variant: latest }),
      makeTask({ ...series("quarterlyTotalRevenue"), variant: "history:1" }),
    ], u => {
      const key = u.searchParams.get("type")!;
      const row = { meta: { symbol: ["AAPL"], type: [key] },
        [key]: [{ asOfDate: "2025-12-31", currencyCode: "USD", reportedValue: { raw: 1 } }] };
      return { timeseries: { result: [row] } };
    });
    const tasks = await listYahooTasks(r.runId);
    assert.equal(tasks.find(t => t.variant === latest)?.terminal, "missing-revenue");
    assert.equal(tasks.find(t => t.variant === "history:1")?.status, "complete");
  }
});
test("a split historical quarter stays outside current revenue coverage", async () => {
  const r = await run([
    series("EQT07_12M"),
    makeTask({ ...series("EQT07_12M,EQT07_3M"), variant: "history:1" }),
  ], u => ({ timeseries: { result: [revenueRow(u.searchParams.get("type")!.split(",")[0])] } }));
  const tasks = await listYahooTasks(r.runId);
  assert.equal(tasks.find(t => t.variant.startsWith("series:"))?.terminal, "missing-revenue");
  assert.equal(tasks.find(t => t.request.query?.type === "EQT07_3M")?.status, "complete");
});
test("verifier checks total revenue identity, period and value basis", () => {
  const entries = [{ asOfDate: "2025-12-31", currencyCode: "USD", periodType: "3M", restatedValue: { raw: 42 } }];
  assert.equal(revenuePeriod("EQ2CG_3M", entries), null);
  assert.equal(revenuePeriod("EQT07_3M", entries), "3M");
  assert.equal(revenuePeriod("EQT07_TTM", [{ ...entries[0], periodType: "TTM" }]), "TTM");
  assert.equal(revenuePeriod("EQ2CG_TTM", [{ ...entries[0], periodType: "TTM" }]), null);
  assert.equal(revenuePeriod("quarterlyTotalRevenue", entries), null);
  assert.equal(revenuePeriod("EQT07_3M", [{ ...entries[0], periodType: undefined }]), null);
  assert.equal(revenuePeriod("quarterlyTotalRevenue", [{ ...entries[0], reportedValue: { raw: 0 } }]), "3M");
});
test("verifier excludes history from annual and quarterly coverage", () => {
  const audit = businessAudit({ symbols: ["AAPL"], includeDiscovery: false }, now, [], []);
  for (const [variant, key] of [["series:1", "EQT07_12M"], ["history:1", "EQT07_3M"]]) {
    audit.observe({ scope_key: "symbol:AAPL", dataset: "statements", variant, status: "complete", terminal: "complete" },
      { http_status: 200, query_json: JSON.stringify({ type: key, period1: 0, period2: now / 1000 }),
        body_text: JSON.stringify({ timeseries: { result: [revenueRow(key)] } }) }, assert.fail);
  }
  assert.deepEqual(audit.finish().symbols.AAPL.revenue, ["12M"]);
});
test("wrong company and wrong period are not evidence of annual revenue", async () => {
  for (const [symbol, periodType] of [
    ["MSFT", "12M"],
    ["AAPL", "3M"],
  ]) {
    const r = await run([series("EQT07_12M,EQT07_3M")], () => ({
      timeseries: {
        result: ["EQT07_12M", "EQT07_3M"].map((key) => ({
          meta: { type: [key], symbol: [symbol] },
          [key]: [
            { asOfDate: "2026-09-30", currencyCode: "USD", periodType: key.endsWith("_3M") ? "3M" : periodType, restatedValue: { raw: 1 } },
          ],
        })),
      },
    }));
    assert.ok(r.tasks.failed);
  }
});
test("screener drift triggers a fresh snapshot without mixing the old generation", async () => {
  let generation = 0;
  const result = await run([custom], (_, body) => {
    if (!body.offset) generation++;
    const total = generation === 1 && !body.offset ? 3 : 2;
    return {
      finance: { result: [{
        start: body.offset, total, rawCriteria: regionalRule, snapshotId: "round-" + generation,
        quotes: [regionalEquity(generation === 1 ? "NVDA" : body.offset ? "AAPL" : "MSFT")],
      }] },
    };
  });
  assert.equal(result.status, "success");
  assert.equal(generation, 2);
  assert.equal(result.captures, 4);
  const { sqliteDatabase } = await import("../src/storage/sqlite.js");
  const db = await sqliteDatabase();
  const members = db.prepare(
    `SELECT m.symbol, m.exchange, v.member_complete FROM yahoo_members m
     JOIN yahoo_member_versions v ON v.id=m.version_id WHERE v.run_id=? ORDER BY m.symbol`
  ).all(result.runId);
  assert.deepEqual(members.map((m: any) => [m.symbol,m.exchange,m.member_complete]), [["AAPL","NMS",1],["MSFT","NMS",1]]);
});
test("official screener redirect remains readable, consent scripts are never requested", async () => {
  const seed = catalog.find((t) => t.variant === "seed:3")!;
  const paths: string[] = [];
  const report = await run(
    [seed],
    (url) => {
      paths.push(url.pathname);
      if (url.pathname === "/screener/")
        return new Response(null, { status: 301, headers: { location: "/research-hub/screener/" } });
      return new Response('<script src="https://s.yimg.com/oa/consent.js"></script>');
    },
    { symbols: ["AAPL"], includeDiscovery: true },
  );
  assert.equal(report.status, "success");
  assert.equal(report.tasks.complete, 1);
  assert.deepEqual(paths, ["/screener/", "/research-hub/screener/"]);
});
test("resume retries transport failures with no capture, skipping prohibited assets", async () => {
  const seed = catalog.find((t) => t.variant === "seed:3")!;
  const asset = makeTask({
    dataset: "discovery-asset",
    scopeKey: seed.scopeKey,
    variant: "script:denied",
    request: {
      host: "s.yimg.com",
      path: "/oa/consent.js",
      method: "GET",
      purpose: "discovery-asset",
    },
  });
  const { id } = await createYahooRun({
    manifest: { symbols: ["AAPL"] },
    catalogVersion: CATALOG_VERSION,
    tasks: [seed, asset],
  });
  const { markYahooTask, finishYahooRun } = await import("../src/storage/yahoo-full.js");
  for (const t of [seed, asset]) await markYahooTask(id, t, "failed", "transport-rejected", "rejected");
  await finishYahooRun(id, "partial");
  const report = await resumeYahooFull(id, { transport: transport(() => new Response("public page")) });
  assert.equal(report.tasks.complete, 1);
  assert.equal(report.tasks.unprobed, 1);
  assert.equal(report.requestsUsed, 1);
});
test("byte budget never archives a partial or oversized response; run continues with a higher ceiling", async () => {
  const payload = { news: [{ uuid: "article-123" }] };
  const r = await run([task("search")], () => payload, { queries: ["AAPL"], maxBytes: 1 });
  assert.equal(r.status, "paused");
  assert.equal(r.tasks.pending, 1);
  assert.equal(r.bytesUsed, 0);
  assert.equal(r.captures, 0);
  assert.equal(r.requestsUsed, 1);
  const resumed = await resumeYahooFull(r.runId, { maxBytes: 10000, transport: transport(() => payload) });
  assert.equal(resumed.status, "success");
  assert.equal(resumed.requestsUsed, 4);
});
test("request budget is durably reserved before I/O", async () => {
  const { getYahooRun } = await import("../src/storage/yahoo-full.js");
  const { id } = await createYahooRun({
    manifest: { queries: ["AAPL"] },
    catalogVersion: CATALOG_VERSION,
    tasks: [task("search")],
  });
  const observed: number[] = [];
  const r = await resumeYahooFull(id, {
    transport: transport(async () => {
      observed.push((await getYahooRun(id)).requestsUsed);
      return Response.json({ news: [], quotes: [] });
    }),
  });
  assert.deepEqual(observed, [1]);
  assert.equal(r.requestsUsed, 1);
});
test("metadata-only summary and malformed option identifiers cannot be complete", async () => {
  for (const modules of [{ meta: { symbol: "AAPL" } }, { price: { symbol: "AAPL", regularMarketPrice: null } }]) {
    const r = await run([task("summary")], () => ({ quoteSummary: { result: [modules] } }));
    assert.equal(r.tasks.failed, 1);
  }
});
test("option contract date and direction agree with its chain", async () => {
  for (const id of ["bad", "AAPL700102C00042000", "AAPL700101P00042000"]) {
    const r = await run([task("options")], () => ({
      optionChain: {
        result: [
          {
            underlyingSymbol: "AAPL",
            expirationDates: [10],
            options: [{ expirationDate: 10, calls: [{ contractSymbol: id, expiration: 10, strike: 42 }], puts: [] }],
          },
        ],
      },
    }));
    assert.equal(r.tasks.failed, 1);
  }
});
test("run report surfaces failures beyond the first 500 coverage rows", async () => {
  const tasks = Array.from({ length: 501 }, (_, i) =>
    makeTask({ ...task("quote"), variant: String(i).padStart(3, "0") }),
  );
  const { id } = await createYahooRun({ manifest: { symbols: ["AAPL"] }, catalogVersion: CATALOG_VERSION, tasks });
  const { markYahooTask, finishYahooRun } = await import("../src/storage/yahoo-full.js");
  for (const t of tasks)
    await markYahooTask(
      id,
      t,
      "failed",
      "invalid-business-data",
      t.variant === "500" ? "late failure" : "other failure",
    );
  await finishYahooRun(id, "partial");
  const r = await resumeYahooFull(id);
  assert.ok(r.issues.includes("late failure"));
});
test("screener cannot publish a snapshot without a total or real offset", async () => {
  for (const fields of [{ start: 0 }, { total: 1 }]) {
    const r = await run([custom], () => ({ finance: { result: [{ ...fields, quotes: [{ symbol: "A" }] }] } }));
    assert.ok(r.tasks.failed);
  }
});
test("search count growth cannot hide a later offset page", async () => {
  const r = await run([task("search")], (u) => {
    const start = Number(u.searchParams.get("start"));
    const count = Number(u.searchParams.get("newsCount"));
    const names = start ? ["a", "b", "c"].slice(start, start + 1) : count > 50 ? ["a", "b"] : ["a"];
    return { news: names.map((uuid) => ({ uuid })) };
  });
  assert.ok((await listYahooTasks(r.runId)).some((t) => t.variant === "start:2"));
});
test("manifest rejects credentials before persistence", () => {
  for (const input of [
    { queries: ["apple?token=marker"] },
    { symbols: ["AAPL?crumb=marker"] },
    { lang: "Bearer marker" },
  ]) {
    assert.throws(() => validateManifest(input), /sensitive/i);
  }
});
test("a discovered shares_out response with nested metadata only remains limited", async () => {
  const dynamic = makeTask({ ...series("shares_out"), dataset: "dynamic", dynamic: true });
  const r = await run([dynamic], () => ({
    timeseries: { result: [{ meta: { symbol: ["AAPL"], type: ["shares_out"] } }], error: null },
  }));
  assert.equal(r.status, "limited");
  assert.ok(r.leaves > 0);
});
test("statement-only verification also requires quarterly revenue for other companies", async () => {
  const t = makeTask({ ...series("EQT07_12M,EQT07_3M"), scopeKey: "symbol:MSFT" });
  const r = await run(
    [t],
    () => ({
      timeseries: {
        result: [
          {
            meta: { symbol: ["MSFT"], type: ["EQT07_12M"] },
            EQT07_12M: [{ asOfDate: "2026-09-30", currencyCode: "USD", periodType: "12M", restatedValue: { raw: 2 } }],
          },
          { meta: { symbol: ["MSFT"], type: ["EQT07_3M"] } },
        ],
      },
    }),
    { symbols: ["MSFT"] },
  );
  assert.ok(r.tasks.failed);
});
test("universe expansion uses the complete membership after a page boundary restart", async () => {
  const regional = makeTask({ ...custom, scopeKey: "universe:US" });
  const response = (_: URL, body: any) => ({
    finance: { result: [{
      start: body.offset, total: 2, rawCriteria: regionalRule, snapshotId: "universe-v1",
      quotes: [regionalEquity(body.offset ? "AAA" : "BBB")],
    }] },
  });
  const first = await run([regional], response, { universe: ["US"], maxRequests: 3, includeDiscovery: false });
  assert.equal(first.status, "paused");
  assert.ok(!(await listYahooTasks(first.runId)).some((t) => t.dataset === "symbol-seed"));
  const second = await resumeYahooFull(first.runId, { maxRequests: 6, transport: transport(response) });
  assert.equal(second.status, "paused");
  const seeds = (await listYahooTasks(first.runId)).filter((t) => t.dataset === "symbol-seed");
  assert.deepEqual(seeds.map((t) => t.variant).sort(), ["symbol:AAA", "symbol:BBB"]);
  const third = await resumeYahooFull(first.runId, { maxRequests: 7, transport: transport(response) });
  assert.equal(third.status, "paused");
  const expanded = await listYahooTasks(first.runId);
  assert.equal(expanded.filter((t) => t.dataset === "quote" && t.scopeKey === "symbol:AAA").length, 1);
  assert.ok(!expanded.some((t) => t.dataset === "discovery-page"));
});

test("double interruption never strands a reopened task behind a terminal report", async () => {
  const {sqliteDatabase} = await import("../src/storage/sqlite.js");
  const {markYahooTask,finishYahooRun,getYahooRun} = await import("../src/storage/yahoo-full.js");
  const t=task("search");
  const {id}=await createYahooRun({manifest:{queries:["JPM"]},catalogVersion:CATALOG_VERSION,tasks:[t]});
  await markYahooTask(id,t,"failed","transport-rejected","rejected");
  await finishYahooRun(id,"partial");
  const db=await sqliteDatabase();
  db.exec("CREATE TEMP TRIGGER interrupt BEFORE INSERT ON yahoo_captures BEGIN SELECT RAISE(ABORT,'mock interruption'); END");
  const http=transport(()=>({quotes:[{symbol:"JPM"}]}));
  try {
    await assert.rejects(resumeYahooFull(id,{transport:http}), /mock interruption/);
  } finally {
    db.exec("DROP TRIGGER interrupt");
  }
  const interrupted=await getYahooRun(id);
  const report=await resumeYahooFull(id,{transport:http});
  assert.equal(report.status,"success");
  assert.equal(interrupted.status,"running");
  assert.ok(report.captures>0);
  assert.equal(report.tasks.pending,undefined);
});

test("empty root search is limited but a continuation may finish empty", async () => {
  const empty=await run([task("search")],()=>({quotes:[],news:[]}));
  assert.equal(empty.status,"limited");
  const ok=await run([task("search")],u=>Number(u.searchParams.get("start"))===0?{quotes:[{symbol:"JPM"}]}:{quotes:[]});
  assert.equal(ok.status,"success");
});

// Keep these cases aligned with test_option_contract_identity_and_strike in the warehouse.
for (const [contractSymbol, strike, valid] of [
  ["AAPL250117C00010000", 10, true],
  ["AAPL250117C00010001", 10.001, true],
  ["MSFT250117C00010000 ", 10, false],
  ["AAPL250117C00010000 ", 10, false],
  ["AAPL250117C00010000", 777, false],
  ["AAPL250117C00010000", 10.0001, false],
  ["AAPL250117C00000000", 0, false],
  ["AAPL250117C00010000", -10, false],
  ["AAPL250117C00010000", "10", false],
  ["AAPL250117C00010000", undefined, false],
] as const) {
  const expiration = 1737072000;
  const body = { optionChain: { result: [{
    underlyingSymbol: "AAPL", expirationDates: [expiration],
    options: [{ expirationDate: expiration, calls: [{ contractSymbol, expiration, strike }], puts: [] }],
  }] } };
  const label = JSON.stringify([contractSymbol, strike]);
  test("option collection checks OCC identity and strike " + label, async () => {
    const r = await run([task("options")], () => body);
    assert.equal(r.tasks[valid ? "complete" : "failed"], 1);
  });
  test("offline option verification checks OCC identity and strike " + label, () => {
    const audit = businessAudit({ symbols: ["AAPL"], includeDiscovery: false }, now, [], []);
    const issues: string[] = [];
    audit.observe({ scope_key: "symbol:AAPL", dataset: "options", status: "complete", terminal: "complete", variant: "root" },
      { http_status: 200, variant: "root", query_json: "{}", body_text: JSON.stringify(body) },
      issue => issues.push(issue));
    assert.equal(issues.length, valid ? 0 : 1);
  });
}

test("offline option verification rejects foreign contract roots even in previously completed captures", () => {
  const audit = businessAudit({ symbols: ["AAPL"], includeDiscovery: false }, now, [], []);
  const issues: string[] = [];
  audit.observe({ scope_key: "symbol:AAPL", dataset: "options", status: "complete", terminal: "complete", variant: "root" },
    { http_status: 200, variant: "root", query_json: "{}", body_text: JSON.stringify({ optionChain: { result: [{
      underlyingSymbol: "AAPL", expirationDates: [10],
      options: [{ expirationDate: 10, calls: [{ contractSymbol: "MSFT700101C00042000", expiration: 10, strike: 42 }], puts: [] }],
    }] } }) }, issue => issues.push(issue));
  assert.ok(issues.some(issue => /contract/i.test(issue)));
});

test("option response must identify one underlying consistently including its embedded quote", async () => {
  const chain = {
    underlyingSymbol: "AAPL", expirationDates: [10],
    options: [{ expirationDate: 10, calls: [{ contractSymbol: "AAPL700101C00042000", expiration: 10, strike: 42 }], puts: [] }],
  };
  for (const result of [[{ ...chain, quote: { symbol: "MSFT" } }], [chain, { ...chain, underlyingSymbol: "MSFT" }]]) {
    const r = await run([task("options")], () => ({ optionChain: { result } }));
    assert.equal(r.tasks.failed, 1);
  }
});
