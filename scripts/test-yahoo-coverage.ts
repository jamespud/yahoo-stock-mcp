import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { Response } from "undici";
import { checkTemplates, probePlan } from "./yahoo-template-canary.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";

const replay = JSON.parse(
  gunzipSync(readFileSync(new URL("../tests/fixtures/yahoo-research/replay.json.gz", import.meta.url))).toString(),
);
const templates: { sourceUrl: string; text: string }[] = replay.templates;
const root = "https://s.yimg.com/uc/finance/nimbus/_app/immutable/";
const day = new Date("2026-12-01T12:00:00Z");

function playback(fault: string) {
  const files = new Map(templates.map((f) => [f.sourceUrl, f.text]));
  const valuation = templates.find((f) => f.sourceUrl.includes("ValuationMeasuresToolbar"))!.sourceUrl;
  const scripts = templates
    .filter((f) => f.sourceUrl !== valuation)
    .filter((f) => fault !== "omitted import" || !f.sourceUrl.includes("balanceSheet_B"))
    .map((f) => 'import("./' + f.sourceUrl.split("/").pop() + '")');
  files.set(
    root + "entry/app.hash.js",
    'import("../nodes/41.hash.js"),import("../nodes/219.hash.js"),"/(app)/quote/[symbol]/(financials)/financials":[189,[2,39,41]],"/(app)/quote/[symbol]/key-statistics":[219,[2,39]]',
  );
  files.set(root + "nodes/41.hash.js", 'import{a}from"../chunks/41.hash.js"');
  files.set(root + "nodes/219.hash.js", 'import{a}from"../chunks/' + valuation.split("/").pop() + '"');
  files.set(root + "chunks/41.hash.js", scripts.join(","));
  return new YahooCaptureTransport({
    fetcher: async (raw) => {
      const url = new URL(raw);
      if (fault === "page" && url.pathname.endsWith("/cash-flow/")) return new Response("<html/>");
      if (url.hostname === "finance.yahoo.com")
        return new Response('<script>import("' + root + 'entry/app.hash.js")</script>');
      if (url.hostname === "s.yimg.com") {
        const text = files.get(url.href)!;
        if (fault === "asset" && url.pathname.includes("balanceSheet_B")) return new Response("invalid");
        if (fault === "blocked" && url.pathname.includes("balanceSheet_B")) return new Response("", { status: 403 });
        return new Response(
          fault === "layout" && url.pathname.includes("balanceSheet_B")
            ? text.replace('key:"TotalAssets"', 'bad:"TotalAssets"')
            : text,
        );
      }
      if (fault === "limited") return new Response("", { status: 429 });
      const symbol = url.pathname.split("/").pop();
      const sample = replay.samples.find((s: any) => s.symbol === symbol);
      const current = Number(url.searchParams.get("period2")) === day.getTime() / 1000;
      const keys = url.searchParams.get("type")!.split(",");
      if (!current && (fault === "history" || fault === "onlyRevenue"))
        return Response.json({ timeseries: { result: [] } });
      const result = keys
        .filter((k) => fault !== "onlyRevenue" || /^EQT07_(3|12)M$/.test(k))
        .map((k) => {
          if (k === "shares_out") return sample.shares;
          return { meta: { symbol: [symbol], type: [k] }, [k]: (current ? sample.latest : sample.backfill)[k] };
        });
      return Response.json({ timeseries: { result } });
    },
  });
}

const daily = probePlan(new Date("2026-12-24T12:00:00Z"));
const layoutsOnly = { ...daily, symbols: [] };
const marker = "UNTRUSTED";
for (const [mode, category, status, attempts] of [
  ["timeout", "timeout", null, 3],
  ["unknown", "network", null, 3],
  ["redirect", "redirect", 302, 1],
  ["unavailable", "http-503", 503, 3],
  ["denied", "http-403", 403, 1],
  ["limited", "rate-limit", 429, 1],
  ["empty", "parse", 200, 1],
] as const) {
  test("canary classifies " + mode + " without disclosing errors or inventing drift", async () => {
    const transport = new YahooCaptureTransport({
      sleep: async () => {},
      fetcher: async () => {
        if (mode === "timeout") throw new DOMException(marker, "TimeoutError");
        if (mode === "unknown") throw new Error(marker, { cause: { code: marker } });
        if (mode === "redirect") return Response.redirect("https://invalid.example/?crumb=" + marker, 302);
        return new Response(marker, { status: status!, headers: { "retry-after": "120" } });
      },
    });
    const report = await checkTemplates(mode === "limited" ? daily : layoutsOnly, transport);
    assert.ok(report.errors[0].includes(category));
    assert.equal(report.missing, null);
    assert.equal(report.missingMappings, null);
    assert.doesNotMatch(JSON.stringify(report), /UNTRUSTED|HTTP 0|missing layout|semantics or coverage/);
    const first = report.diagnostics[0];
    assert.equal(first.resource, "financials");
    assert.equal(first.category, category);
    assert.equal(first.lastHttpStatus, status);
    assert.equal(first.attempts, attempts);
    assert.ok(first.elapsedMs >= 0);
    assert.equal(first.causeCode, null);
    if (mode === "limited") {
      assert.equal(first.retryAfterMs, 120000);
      assert.equal(transport.requestsUsed, 1);
    }
  });
}

test("last HTTP survives later DNS failures without changing archive status", async () => {
  let calls = 0;
  const transport = new YahooCaptureTransport({
    sleep: async () => {},
    fetcher: async () => {
      if (calls++ % 3 === 0) return new Response("", { status: 503 });
      throw new TypeError(marker, { cause: { code: "ENOTFOUND", hostname: marker } });
    },
  });
  const { seriesTasks } = await import("../src/providers/yahoo-catalog.js");
  const result = await transport.capture(seriesTasks("AAPL", ["shares_out"], day.getTime())[0]);
  assert.equal(result.status, 0);
  assert.equal(result.error, "Yahoo network request failed");
  assert.doesNotMatch(JSON.stringify(result), /ENOTFOUND|UNTRUSTED/);
  const report = await checkTemplates(layoutsOnly, transport);
  assert.doesNotMatch(JSON.stringify(report), /UNTRUSTED/);
  const first = report.diagnostics[0];
  assert.equal(first.phase, "fetch");
  assert.equal(first.causeCode, "ENOTFOUND");
  assert.equal(first.lastHttpStatus, 503);
  assert.equal(first.category, "network");
});

test("oversized response headers are distinguishable from a lost connection", async () => {
  const transport = new YahooCaptureTransport({
    maxRetries: 0,
    fetcher: async () => { throw new TypeError(marker, { cause: { code: "UND_ERR_HEADERS_OVERFLOW" } }); },
  });
  const report = await checkTemplates(layoutsOnly, transport);
  assert.equal(report.diagnostics[0].causeCode, "UND_ERR_HEADERS_OVERFLOW");
  assert.equal(report.diagnostics[0].lastHttpStatus, null);
  assert.doesNotMatch(JSON.stringify(report), /UNTRUSTED/);
});

test("body read failure retains HTTP 200 and only the known socket code", async () => {
  const transport = new YahooCaptureTransport({
    maxRetries: 0,
    fetcher: async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error(marker, { cause: { code: "UND_ERR_SOCKET" } })); },
    })),
  });
  const report = await checkTemplates(layoutsOnly, transport);
  assert.equal(report.missing, null);
  assert.doesNotMatch(JSON.stringify(report), /UNTRUSTED/);
  const first = report.diagnostics[0];
  assert.equal(first.phase, "body");
  assert.equal(first.causeCode, "UND_ERR_SOCKET");
  assert.equal(first.lastHttpStatus, 200);
});

for (const fault of ["page", "asset", "blocked", "omitted import"]) {
  test("partial layout coverage preserves independent series probes: " + fault, async () => {
    const report = await checkTemplates({ ...daily, day }, playback(fault));
    assert.ok(report.keys > 0);
    assert.equal(report.missing, null);
    assert.equal(report.missingMappings, null);
    assert.equal(report.symbols.AAPL.valued, 6);
    assert.ok(report.errors.length);
    assert.equal(report.checks.semantics, "unknown");
    assert.equal(report.checks.series, "pass");
    assert.equal(report.checks.fetch, fault === "blocked" ? "fail" : "pass");
    if (fault !== "blocked") assert.equal(report.checks.parse, "fail");
  });
}

test("deadline ends all probes without leaking the abort reason", async () => {
  const transport = new YahooCaptureTransport({ fetcher: async () => new Response("") });
  transport.signal = AbortSignal.abort(new Error(marker));
  const report = await checkTemplates(daily, transport);
  assert.equal(report.errors.length, 1);
  assert.equal(report.diagnostics[0].category, "aborted");
  assert.equal(report.diagnostics[0].attempts, 0);
  assert.equal(report.checks.series, "unknown");
  assert.doesNotMatch(JSON.stringify(report), /UNTRUSTED/);
});

test("a series 429 stops all probes without invalidating completed template coverage", async () => {
  const report = await checkTemplates(daily, playback("limited"));
  assert.equal(report.missing, 0);
  assert.equal(report.missingMappings, 0);
  assert.equal(report.errors.length, 1);
  assert.equal(report.diagnostics[0].resource, "timeseries");
  assert.equal(report.diagnostics[0].category, "rate-limit");
  assert.equal(report.checks.series, "fail");
});

test("a lost mapping on a parsed layout still hard-fails semantic checks", async () => {
  const report = await checkTemplates(layoutsOnly, playback("layout"));
  assert.ok(report.missingMappings && report.missingMappings > 0);
  assert.equal(report.checks.semantics, "fail");
  assert.ok(report.errors.some(error => error.includes("missing layout mappings")));
});

test("monthly controls accept the reference corpus including JPM's absent EBITDA", async () => {
  const result = await checkTemplates(probePlan(day), playback(""));
  assert.deepEqual(result.errors, []);
  assert.equal(result.layouts, 13);
});
for (const fault of ["history", "layout", "onlyRevenue"])
  test("monthly canary rejects " + fault, async () => {
    const result = await checkTemplates(probePlan(day), playback(fault));
    assert.ok(result.errors.length > 0, JSON.stringify(result));
  });

test("matrix rejects revenue-only coverage, mixed identities, empty summaries and changed prices together", () => {
  const script = `
    process.argv.push("matrix","--to","2025-06-12");
    const {createRequire}=await import("node:module");
    let bars=0;
    createRequire(process.cwd()+"/package.json")("undici").fetch=async raw=>{
      const u=new URL(raw),symbol=u.pathname.split("/").pop();
      if(u.host==="fc.yahoo.com")return new Response("",{headers:{"set-cookie":"A=B"}});
      if(u.pathname.includes("getcrumb"))return new Response("sample");
      if(u.pathname.includes("timeseries"))return Response.json({timeseries:{result:u.searchParams.get("type").split(",").map(k=>({
        meta:{type:[k],symbol:symbol==="MSFT"?[symbol,"OTHER"]:[symbol]},
        [k]:k.startsWith("EQT07_")?[{asOfDate:"2024-12-31",periodType:k.split("_")[1],currencyCode:"USD",restatedValue:{raw:1}}]:[]
      }))}});
      if(u.pathname.includes("quoteSummary"))return Response.json({quoteSummary:{result:[{price:{symbol,maxAge:1}}]}});
      return Response.json({chart:{result:[{meta:{symbol,dataGranularity:u.searchParams.get("interval")},timestamp:[Number(u.searchParams.get("period1"))+1],indicators:{quote:[{close:[++bars%2?111:999]}]}}]}});
    };
    await import("./scripts/verify-yahoo-matrix.ts");
  `;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, YAHOO_STOCK_MCP_REQUEST_DELAY_MS: "0" },
    timeout: 20000,
  });
  const { blockers } = JSON.parse(child.stdout);
  const msg = blockers.join("\n");
  assert.match(msg, /AAPL .*coverage/);
  assert.match(msg, /MSFT .*identity/);
  assert.match(msg, /empty or failed summary/);
  assert.match(msg, /OHLCV mismatch/);
  assert.equal(child.status, 1);
});

test("full business audit checks the known-valued field set, even if all names return", async () => {
  const { businessAudit } = await import("./yahoo-verifier-business.js");
  const { YAHOO_SERIES_SPECS } = await import("../src/providers/yahoo-financial-catalog.js");
  const issues: string[] = [];
  const audit = businessAudit({ symbols: ["AAPL"], includeDiscovery: false }, day.getTime(), [], issues);
  const t = { scope_key: "symbol:AAPL", variant: "root", status: "complete", terminal: "complete" };
  audit.observe(
    { ...t, dataset: "quote" },
    {
      http_status: 200,
      query_json: "{}",
      body_text: JSON.stringify({
        quoteResponse: { result: [{ symbol: "AAPL", quoteType: "EQUITY", regularMarketPrice: 12 }] },
      }),
    },
    assert.fail,
  );
  const keys = YAHOO_SERIES_SPECS.map((k) => k.key);
  const result = keys.map((key) => ({
    meta: { symbol: ["AAPL"], type: [key] },
    [key]: key.startsWith("EQT07_")
      ? [
          {
            asOfDate: "2025-12-31",
            periodType: key.split("_")[1],
            currencyCode: "USD",
            restatedValue: { raw: 12 },
          },
        ]
      : [],
  }));
  audit.observe(
    { ...t, dataset: "statements" },
    {
      http_status: 200,
      query_json: JSON.stringify({ type: keys.join(","), period1: 0, period2: day.getTime() / 1000 }),
      body_text: JSON.stringify({ timeseries: { result } }),
    },
    assert.fail,
  );
  audit.finish();
  assert.ok(issues.some((i) => i.includes("missing valued core")));
});

test("direct Yahoo template pages accept 38 KiB response headers and reject oversized ones", () => {
  // Exercise Undici's actual parser without sending credentials or using the public network.
  const script = `
    import { createServer } from "node:http";
    import { createRequire } from "node:module";
    import assert from "node:assert/strict";
    const undici = createRequire(process.cwd() + "/package.json")("undici");
    const original = undici.fetch;
    let size = 38;
    const server = createServer((_, res) => {
      res.setHeader("x-fixture", "x".repeat(size * 1024));
      res.end("fixture");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      undici.fetch = (_, init) => original("http://127.0.0.1:" + server.address().port, init);
      const { YahooCaptureTransport, YahooTransportDiagnostic } = await import("./src/providers/yahoo-transport.ts");
      const { makeTask } = await import("./src/providers/yahoo-contracts.ts");
      const path = "/quote/AAPL/financials/";
      const task = makeTask({ dataset: "discovery-page", scopeKey: "templates:shared", variant: path,
        request: { host: "finance.yahoo.com", path, method: "GET", purpose: "discovery-page", persistBody: false } });
      const transport = new YahooCaptureTransport({ maxRetries: 0 });
      assert.equal((await transport.capture(task)).status, 200);
      size = 70;
      const diagnostic = new YahooTransportDiagnostic();
      assert.equal((await transport.capture(task, { diagnostic })).status, 0);
      assert.equal(diagnostic.causeCode, "UND_ERR_HEADERS_OVERFLOW");
    } finally {
      server.close();
      server.closeAllConnections();
    }
  `;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 10000,
    env: { ...process.env, YAHOO_STOCK_MCP_PROXY_URL: "", YAHOO_STOCK_MCP_REQUEST_DELAY_MS: "0" },
  });
  assert.equal(child.status, 0, child.stderr);
});
