import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { buildCatalogTasks, CATALOG_VERSION, seriesTasks } from "../src/providers/yahoo-catalog.js";
import { canonicalQuery, makeTask, type YahooTask } from "../src/providers/yahoo-contracts.js";
import { flattenResponseText } from "../src/providers/yahoo-transport.js";
import { readSeriesPage } from "../src/services/yahoo-backfill.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend } from "../src/storage/sqlite.js";
import { createYahooRun, finishYahooRun, listPendingYahooTasks, saveYahooCapture } from "../src/storage/yahoo-full.js";

const root = resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-verifier-test-"));
const dbPath = resolve(tmp, "fixture.db");
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
const conn = openDatabase(dbPath);
applySqliteMigrations(conn);
const base = { symbols: ["ABC", "FUND"], regions: ["US"], includeDiscovery: false };
const first = Date.UTC(2030, 0, 18) / 1000;
const next = first + 7 * 86400;
// After 18 batches of 55, the first seven keys of batch 19 complete the 997 core series.
// Batches 1–19 now contain only required keys. Retain seven results in
// the first speculative batch and individually probe the omitted 48.
const retainedProbes = 7;

function response(t: YahooTask, fault: string) {
  const symbol = t.scopeKey.slice(7);
  const equity = symbol === "ABC";
  const q = t.request.query!;
  switch (t.dataset) {
    case "quote":
      return { quoteResponse: { result: [{ symbol, region: "US", quoteType: equity ? "EQUITY" : "ETF", regularMarketPrice: 42,
        "x/y~": [true, null, [], {}, "BIG"], more: Array(510).fill(1), long: "深".repeat(90000) }] } };
    case "summary": {
      const price = fault === "shell" ? { symbol, maxAge: 1 } :
        { symbol: fault === "wrongSummary" ? "OTHER" : symbol, regularMarketPrice: 42 };
      return { quoteSummary: { result: [fault === "unknownModule" ? { unknown: price } : { price }] } };
    }
    case "series":
    case "statements": {
      if (fault === "series-shell" && t.variant === "template:0") return { finance: { result: [{ price: 42 }] } };
      if (["split", "unresolved"].includes(fault) && equity && t.variant === "template:0")
        return { timeseries: { result: [] } };
      return { timeseries: { result: String(q.type).split(",").map(key => {
        const meta = { symbol: [symbol], type: [key] };
        if (t.variant.startsWith("history:")) return { meta, [key]: [] };
        if (key === "shares_out") return { meta, timestamp: [1700000000], shares_out: [42] };
        const item = { periodType: key.split("_")[1], currencyCode: "USD",
          asOfDate: fault === "future" && key === "EQT07_3M" ? "2099-12-31" : "2025-12-31", restatedValue: { raw: 15 } };
        if (fault.startsWith("history") && key === "EQ001_3M")
          return { meta, [key]: [item, { ...item, asOfDate: "2024-09-30" }] };
        if (fault === "legacyId" && key === "quarterlyTotalRevenue")
          return { meta, [key]: [{ ...item, dataIdV2: "EQ2CG", reportedValue: { raw: 42 } }] };
        const empty = key === fault || key === "annualTotalRevenue" || key === "quarterlyTotalRevenue" ||
          (fault === "legacyId" && key === "EQT07_3M");
        return { meta, [key]: empty ? [] : [item] };
      }) } };
    }
    case "chart":
      return { chart: { result: [{ meta: { symbol, dataGranularity: fault === "interval" ? "1d" : q.interval },
        timestamp: [Number(q.period1) + 1], indicators: { quote: [{ close: [42] }] } }] } };
    case "options": {
      const date = q.date && fault !== "expiry" ? next : first;
      const code = new Date(date * 1000).toISOString().slice(2, 10).replaceAll("-", "");
      return { optionChain: { result: equity ? [{ underlyingSymbol: symbol, expirationDates: [first, next],
        options: [{ expirationDate: date, calls: [{ contractSymbol: symbol + code + "C00042000", strike: 42, expiration: date }],
          puts: [{ contractSymbol: symbol + code + "P00042000", strike: 42, expiration: date }] }] }] : [] } };
    }
    case "screener": {
      const parent = t.variant === "custom:region:0";
      const second = t.variant === "custom:region:b:0";
      return { finance: { result: [{ start: 0, total: parent ? 2 : 1,
        quotes: [{ symbol: parent ? "IGNORED" : second && fault !== "members" ? "BBB" : "AAA" }] }] } };
    }
    case "search": return { quotes: [{ symbol }], news: [{ uuid: "unique" }] };
    default: return { finance: { result: [{ symbol: "ABC", price: 42 }] } };
  }
}

async function verify(fault: string) {
  conn.db.exec("DELETE FROM yahoo_runs");
  const now = Date.UTC(2026, 11, 24);
  const incremental = !!fault && fault !== "mixed" && fault !== "missingFull";
  const manifest = { ...base, fullHistory: fault.startsWith("history"), strategy: incremental ? "incremental" as const : "full" as const };
  const tasks = buildCatalogTasks(manifest, now, incremental ? symbol =>
    symbol === "ABC" ? ["EQ001_12M", "EQ001_3M", "shares_out"] : ["EQ001_TTM"] : undefined);
  const options = tasks.find(t => t.dataset === "options" && t.scopeKey === "symbol:ABC")!;
  tasks.push(makeTask({ dataset: "options", scopeKey: options.scopeKey, variant: "expiry:" + next, parentKey: options.taskKey,
    request: { ...options.request, query: { ...options.request.query, date: next } } }));
  const screen = tasks.find(t => t.variant === "custom:region:0")!;
  for (const part of ["a", "b"]) tasks.push(makeTask({ dataset: "screener", scopeKey: screen.scopeKey,
    variant: "custom:region:" + part + ":0", parentKey: screen.taskKey,
    request: { ...screen.request, body: { ...screen.request.body as object, part } } }));
  const partial = fault === "mixed";
  const find = (variant: string) => tasks.find(t => t.scopeKey === "symbol:ABC" && t.variant === variant)!;
  const batch = find("template:0");
  if (fault === "split" || fault === "unresolved") {
    for (const key of String(batch.request.query!.type).split(",")) {
      if (fault === "unresolved" && key === "EQ001_3M") continue;
      tasks.push(...seriesTasks("ABC", [key], now, "probe:" + key, batch.taskKey));
    }
  }
  const retained = find("1m:regular:w1");
  if (partial) {
    for (const parent of [find("series:20"), find("series:21")]) {
      const keys = String(parent.request.query!.type).split(",");
      for (const key of keys.slice(parent.variant === "series:20" ? retainedProbes : 0)) {
        tasks.push(makeTask({ ...parent, parentKey: parent.taskKey, variant: "single:" + key,
          request: { ...parent.request, query: { ...parent.request.query, type: key } } }));
      }
    }
    tasks.push(makeTask({ ...retained, parentKey: retained.taskKey, variant: retained.variant + ":retained",
      request: { ...retained.request, query: { ...retained.request.query, period1: Number(retained.request.query!.period1) + 1 } } }));
  }
  const { id: runId } = await createYahooRun({ manifest, tasks, catalogVersion: CATALOG_VERSION, now: new Date(now).toISOString() });
  // Simulate an archived incremental plan with different cooldowns per symbol.
  if (incremental) conn.db.prepare(`DELETE FROM yahoo_series_plan WHERE run_id=? AND
    ((symbol='ABC' AND series_key NOT IN ('EQ001_12M','EQ001_3M','shares_out'))
      OR (symbol='FUND' AND series_key<>'EQ001_TTM'))`).run(runId);
  if (fault === "missingDiscovery") {
    conn.db.prepare("INSERT INTO yahoo_field_registry VALUES (?, 'EQNEW_3M', '3M', '', '{}', 'discovery')").run(runId);
    conn.db.prepare("INSERT INTO yahoo_field_mappings VALUES (?, 'EQNEW_3M', NULL, 0)").run(runId);
  }
  if (fault === "missingFull" || fault === "missingIncremental") {
    // Keep the original batch label, but request only one of its planned keys.
    const changed = makeTask({ ...batch, request: { ...batch.request, query: { ...batch.request.query, type: "EQ001_12M" } } });
    conn.db.prepare("UPDATE yahoo_tasks SET task_key=?,query_json=? WHERE run_id=? AND task_key=?")
      .run(changed.taskKey, JSON.stringify(canonicalQuery(changed.request.query)), runId, batch.taskKey);
    Object.assign(batch, changed);
  }
  const lastInitial = tasks.at(-1);
  for (const task of tasks) {
    let payload: any = response(task, fault);
    let http = 200;
    let terminal = task === screen ? "partitioned" : "complete";
    if (partial && task.scopeKey === "symbol:ABC") {
      if (task.variant === "series:20") {
        payload.timeseries.result = payload.timeseries.result.slice(0, retainedProbes);
        terminal = "split-into-children";
      } else if (task.variant === "series:21" || task === retained || task.variant.startsWith("single:")) {
        http = task === retained ? 422 : 404;
        terminal = task === retained ? "retry-retained-window" : task.variant.startsWith("single:") ? "unsupported" : "split-into-children";
        payload = { error: "unavailable" };
      } else if (task.variant === "series:2") {
        terminal = "metadata-only";
        payload.timeseries.result = payload.timeseries.result.map(({ meta }: any) => ({ meta }));
      }
    }
    const text = JSON.stringify(payload).replace('"BIG"', "900719925474099312345");
    const body = flattenResponseText(text, "application/json");
    if (task === batch && ["split", "unresolved"].includes(fault)) terminal = "split-into-children";
    const empty = task.scopeKey === "symbol:FUND" && task.dataset === "options";
    const req = task.request;
    const capture = { ...body, id: task.taskKey, taskKey: task.taskKey, dataset: task.dataset, scopeKey: task.scopeKey, variant: task.variant,
      method: req.method, host: req.host, path: req.path, query: canonicalQuery(req.query), body: JSON.stringify(req.body) ?? null,
      status: http, fetchedAt: new Date(now).toISOString(), error: null, dynamic: false,
      byteLength: Buffer.byteLength(body.bodyText), digest: createHash("sha256").update(body.bodyText).digest("hex") };
    const seriesPage = ["series", "statements"].includes(task.dataset) ? readSeriesPage(task, capture) : undefined;
    if (fault === "historyValid" && task.dataset === "quote" && task.scopeKey === "symbol:ABC") {
      // A successful retry must verify with the original failed attempt still archived.
      const error = "Yahoo network request failed";
      await saveYahooCapture({ runId, task, status: "failed", terminal: "transport-failure", issue: error,
        capture: { ...capture, id: "failed-quote", status: 0, error, contentType: null, byteLength: 0,
          bodyText: "", leaves: [], digest: createHash("sha256").update("ERROR:" + error).digest("hex") } });
    }
    await saveYahooCapture({ runId, task, capture, seriesPage,
      status: ["unsupported", "metadata-only"].includes(terminal) ? "limited" : "complete",
      terminal: empty ? "empty" : terminal });
    if (manifest.fullHistory && task === lastInitial) {
      const history = await listPendingYahooTasks(runId);
      const target = history.find(t => t.request.query?.type === "EQ001_3M")!;
      assert.equal(Number(target.request.query!.period2), Date.parse("2024-09-30") / 1000 - 1);
      if (fault === "historyMissing") {
        conn.db.prepare("DELETE FROM yahoo_tasks WHERE run_id=? AND task_key=?").run(runId, target.taskKey);
        history.splice(history.indexOf(target), 1);
      }
      if (fault === "historyWrong") {
        target.request.query!.period2 = Date.parse("2025-12-31") / 1000;
        conn.db.prepare("UPDATE yahoo_tasks SET query_json=? WHERE run_id=? AND task_key=?")
          .run(JSON.stringify(canonicalQuery(target.request.query)), runId, target.taskKey);
      }
      tasks.push(...history);
    }
  }
  await finishYahooRun(runId, "success");
  if (fault === "accounting") conn.db.prepare("UPDATE yahoo_runs SET requests_used=requests_used+1 WHERE id=?").run(runId);
  if (fault === "version") conn.db.prepare("UPDATE yahoo_runs SET catalog_version='obsolete' WHERE id=?").run(runId);
  const damage: Record<string, string> = {
    backfill: "UPDATE yahoo_observations SET is_backfill=1, fetched_at='invalid' WHERE series_key='EQT07_12M'",
    fields: "DELETE FROM yahoo_field_registry WHERE series_key='shares_out'",
    deleted: "DELETE FROM yahoo_observations WHERE series_key='EQ001_3M'",
    corrupt: "UPDATE yahoo_observations SET value=99 WHERE series_key='EQT07_12M'",
    provenance: "UPDATE yahoo_observations SET capture_id=(SELECT id FROM yahoo_captures WHERE dataset='quote' LIMIT 1) WHERE series_key='shares_out'",
    identity: "UPDATE yahoo_observations SET identity_key='bad' WHERE series_key='shares_out'",
    capability: "DELETE FROM yahoo_field_capabilities WHERE series_key='EQ001_12M'",
    status: "UPDATE yahoo_field_capabilities SET status='unsupported' WHERE series_key='EQT07_3M'",
    registry: "DELETE FROM yahoo_field_mappings WHERE series_key='EQ001_3M'",
    integer: "DELETE FROM yahoo_capture_refs WHERE capture_id IN (SELECT id FROM yahoo_captures WHERE dataset='quote')",
    expiryLeaves: "DELETE FROM yahoo_capture_refs WHERE capture_id IN (SELECT id FROM yahoo_captures WHERE dataset='options' AND variant LIKE 'expiry:%')",
    screenLeaves: "DELETE FROM yahoo_capture_refs WHERE capture_id IN (SELECT id FROM yahoo_captures WHERE dataset='screener' AND variant='custom:region:b:0')",
    page: "UPDATE yahoo_capture_refs SET leaf_count=leaf_count+1 WHERE capture_id IN (SELECT id FROM yahoo_captures WHERE variant='1m:regular:w1')",
    revenue: "DELETE FROM yahoo_capture_refs WHERE capture_id IN (SELECT id FROM yahoo_captures WHERE dataset='statements')",
    coverage: "UPDATE yahoo_coverage SET leaf_count=leaf_count+1 WHERE dataset='quote'",
    catalog: "DELETE FROM yahoo_tasks WHERE scope_key='symbol:FUND' AND dataset='lookup'",
    body: "UPDATE yahoo_captures SET digest='bad' WHERE dataset='summary'",
  };
  if (damage[fault]) assert.ok(conn.db.prepare(damage[fault] + " AND run_id=?").run(runId).changes);
  const child = spawnSync(process.execPath, ["--import", "tsx", "scripts/verify-yahoo-full.ts", "--db", dbPath, "--runId", runId],
    { cwd: root, encoding: "utf8", timeout: 30000 });
  assert.ok(child.stdout, child.stderr);
  const report = JSON.parse(child.stdout);
  assert.equal(child.status, report.exitCode);
  return report;
}

function matrix(mode: string) {
  const code = `
    process.argv.push("matrix", "--to", "2025-06-12");
    let charts = 0;
    const { createRequire } = await import("node:module");
    createRequire(process.cwd() + "/package.json")("undici").fetch = async raw => {
      const u = new URL(raw);
      if (u.hostname === "fc.yahoo.com") return new Response("", {headers:{"set-cookie":"A=B"}});
      if (u.pathname.includes("getcrumb")) return new Response("sample");
      const symbol = u.pathname.split("/").at(-1);
      if (u.pathname.includes("timeseries")) return Response.json({timeseries:{result:u.searchParams.get("type").split(",").map(key=>({
        meta:{type:[key],symbol:[symbol]},[key]:key.endsWith("TotalRevenue") ||
          (process.env.CASE==="missingQuarter" && key==="EQT07_3M") ? [] :
          [{asOfDate:"2024-12-31",periodType:key.split("_")[1],currencyCode:"USD",restatedValue:{raw:1}}]
      }))}});
      if (u.pathname.includes("quoteSummary")) return Response.json({quoteSummary:{result:[{price:{symbol,regularMarketPrice:1}}]}});
      const p = Number(u.searchParams.get("period1"));
      return Response.json({chart:{result:[{meta:{symbol,dataGranularity:u.searchParams.get("interval")},timestamp:process.env.CASE==="empty"?[]:[p + (process.env.CASE==="mismatch" && ++charts % 2 === 0 ? 60 : 0)],indicators:{quote:[{open:[1],high:[1],low:[1],close:[1],volume:[1]}]}}]}});
    };
    await import("./scripts/verify-yahoo-matrix.ts");
  `;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code],
    { cwd: root, encoding: "utf8", env: { ...process.env, CASE: mode, YAHOO_STOCK_MCP_REQUEST_DELAY_MS: "0" }, timeout: 15000 });
  assert.ok(child.stdout, child.stderr);
  return { status: child.status, report: JSON.parse(child.stdout) };
}

try {
  const failures: string[] = [];
  for (const fault of ["historyMissing", "historyWrong", "historyValid"]) {
    const result = await verify(fault);
    if (fault === "historyValid" ? result.exitCode !== 0 :
        result.exitCode !== 1 || !/history (child|cutoff)/i.test(result.blockers.join("\n")))
      failures.push(fault + " " + JSON.stringify(result.blockers.slice(0, 3)));
  }
  assert.equal(failures.length, 0, failures.join("\n"));
  const split = await verify("split");
  if (split.exitCode !== 0) failures.push("empty split parent " + JSON.stringify(split.blockers.slice(0, 3)));
  const mixed = await verify("mixed");
  assert.equal(mixed.exitCode, 2, JSON.stringify(mixed.blockers));
  assert.equal(mixed.symbols.ABC.coreCaptured, 997);
  // Batch 2 already includes the empty legacy annual revenue. Only the quarterly legacy key remains.
  assert.equal(mixed.symbols.ABC.withFiniteValues, 1146 - 48 - 55 - 55 - 1);
  for (const [fault, reason] of Object.entries({
    backfill: /observation/i, fields: /registry/i, version: /catalog version/i, deleted: /observation/i, corrupt: /observation/i, provenance: /observation/i,
    identity: /observation/i, capability: /capabilit/i, status: /capabilit/i, registry: /mapping/i,
    missingDiscovery: /missing series.*EQNEW_3M/i, missingIncremental: /missing series/i, missingFull: /missing series/i, unresolved: /unresolved/i,
    wrongSummary: /summary/i, unknownModule: /summary/i, interval: /granularity/i,
    future: /revenue.*3M/i, legacyId: /revenue.*3M/i,
    "series-shell": /invalid series/i, expiryLeaves: /options.*leaf mismatch/i, screenLeaves: /screener.*leaf mismatch/i,
    accounting: /request accounting/i, integer: /leaf/i, page: /leaf/i, revenue: /leaf/i, coverage: /coverage/i, body: /digest/i,
    catalog: /symbol:FUND.*lookup/, expiry: /expir/i, members: /AAA|unique/i, shell: /shell|empty/i,
    EQT07_12M: /revenue.*12M/i, EQT07_3M: /revenue.*3M/i,
  })) {
    const r = await verify(fault);
    if (r.exitCode !== 1 || !reason.test(r.blockers.join("\n"))) failures.push(fault + " " + JSON.stringify(r.blockers.slice(0, 3)));
  }
  const good = await verify("");
  const pages = good.mcp?.seriesPagesByView;
  if (good.exitCode !== 0 || !(good.series?.observations > 500 && pages?.observations > 1 &&
      pages?.capabilities > 1 && pages?.fields > 1 && pages?.templates === 1 &&
      good.mcp?.historyPages > 1 && good.mcp?.payloadPages > good.mcp?.captures))
    failures.push("positive replay " + JSON.stringify(good.blockers.slice(0, 5)));
  const valid = matrix("valid");
  assert.deepEqual(valid.report.financialMatrix.symbols.JPM.revenue.sort(), ["12M", "3M", "TTM"]);
  assert.equal(matrix("missingQuarter").status, 1, "TTM and supplemental data cannot fill a missing quarter");
  if (valid.status !== 0 || valid.report.intradayPagination["1m"].from !== "2025-06-06") failures.push("rolling window");
  if (matrix("empty").status !== 1) failures.push("empty matrix");
  if (matrix("mismatch").status !== 1) failures.push("mismatched matrix");
  assert.deepEqual(failures, []);
  console.log("Yahoo verifier replay passed (SQLite, stdio MCP, negative fixtures and matrix)");
} finally {
  closeStorageBackend();
  conn.close();
  rmSync(tmp, { recursive: true, force: true });
}
