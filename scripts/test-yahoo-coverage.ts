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
      if (url.hostname === "finance.yahoo.com")
        return new Response('<script>import("' + root + 'entry/app.hash.js")</script>');
      if (url.hostname === "s.yimg.com") {
        const text = files.get(url.href)!;
        return new Response(
          fault === "layout" && url.pathname.includes("balanceSheet_B")
            ? text.replace('key:"TotalAssets"', 'bad:"TotalAssets"')
            : text,
        );
      }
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
