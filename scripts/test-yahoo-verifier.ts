import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { buildCatalogTasks, CATALOG_VERSION } from "../src/providers/yahoo-catalog.js";
import { canonicalQuery, makeTask, type YahooTask } from "../src/providers/yahoo-contracts.js";
import { flattenResponseText } from "../src/providers/yahoo-transport.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend } from "../src/storage/sqlite.js";
import { createYahooRun, finishYahooRun, saveYahooCapture } from "../src/storage/yahoo-full.js";

const root = resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-verifier-test-"));
const dbPath = resolve(tmp, "fixture.db");
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
const conn = openDatabase(dbPath);
applySqliteMigrations(conn);
const manifest = { symbols: ["ABC", "FUND"], regions: ["US"], includeDiscovery: false };
const first = Date.UTC(2030, 0, 18) / 1000;
const next = first + 7 * 86400;

function response(t: YahooTask, fault: string) {
  const symbol = t.scopeKey.slice(7);
  const equity = symbol === "ABC";
  const q = t.request.query!;
  switch (t.dataset) {
    case "quote":
      return { quoteResponse: { result: [{ symbol, region: "US", quoteType: equity ? "EQUITY" : "ETF", regularMarketPrice: 42,
        "x/y~": [true, null, [], {}, "BIG"], more: Array(510).fill(1), long: "深".repeat(90000) }] } };
    case "summary":
      return equity && fault === "shell" ? { quoteSummary: { result: [{ meta: { symbol } }] } }
        : { quoteSummary: { result: [{ price: { symbol, regularMarketPrice: 42 } }] } };
    case "statements":
      return { timeseries: { result: equity ? String(q.type).split(",").map(key => ({
        meta: { symbol: [symbol], type: [key] },
        [key]: key === fault || ["annualTotalRevenue", "quarterlyTotalRevenue"].includes(key) ? [] : [{ periodType: key.split("_")[1], asOfDate: "2025-12-31", restatedValue: { raw: 15 } }],
      })) : [] } };
    case "chart":
      return { chart: { result: [{ meta: { symbol }, timestamp: [Number(q.period1) + 1], indicators: { quote: [{ close: [42] }] } }] } };
    case "options": {
      const date = q.date && fault !== "expiry" ? next : first;
      const code = new Date(date * 1000).toISOString().slice(2, 10).replaceAll("-", "");
      return { optionChain: { result: equity ? [{ underlyingSymbol: symbol, expirationDates: [first, next],
        options: [{ expirationDate: date, calls: [{ contractSymbol: symbol + code + "C00042000", expiration: date }],
          puts: [{ contractSymbol: symbol + code + "P00042000", expiration: date }] }] }] : [] } };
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
  const now = Date.now();
  const tasks = buildCatalogTasks(manifest, now);
  const options = tasks.find(t => t.dataset === "options" && t.scopeKey === "symbol:ABC")!;
  tasks.push(makeTask({ dataset: "options", scopeKey: options.scopeKey, variant: "expiry:" + next, parentKey: options.taskKey,
    request: { ...options.request, query: { ...options.request.query, date: next } } }));
  const screen = tasks.find(t => t.variant === "custom:region:0")!;
  for (const part of ["a", "b"]) tasks.push(makeTask({ dataset: "screener", scopeKey: screen.scopeKey,
    variant: "custom:region:" + part + ":0", parentKey: screen.taskKey,
    request: { ...screen.request, body: { ...screen.request.body as object, part } } }));
  const partial = fault === "mixed";
  const find = (variant: string) => tasks.find(t => t.scopeKey === "symbol:ABC" && t.variant === variant)!;
  const retained = find("1m:regular:w1");
  if (partial) {
    for (const parent of [find("series:19"), find("series:20")]) {
      const keys = String(parent.request.query!.type).split(",");
      for (const key of keys.slice(parent.variant === "series:19" ? 4 : 0)) {
        tasks.push(makeTask({ ...parent, parentKey: parent.taskKey, variant: "single:" + key,
          request: { ...parent.request, query: { ...parent.request.query, type: key } } }));
      }
    }
    tasks.push(makeTask({ ...retained, parentKey: retained.taskKey, variant: retained.variant + ":retained",
      request: { ...retained.request, query: { ...retained.request.query, period1: Number(retained.request.query!.period1) + 1 } } }));
  }
  const { id: runId } = await createYahooRun({ manifest, tasks, catalogVersion: CATALOG_VERSION, now: new Date(now).toISOString() });
  for (const task of tasks) {
    let payload: any = response(task, fault);
    let http = 200;
    let terminal = task === screen ? "partitioned" : "complete";
    if (partial && task.scopeKey === "symbol:ABC") {
      if (task.variant === "series:19") {
        payload.timeseries.result = payload.timeseries.result.slice(0, 4);
        terminal = "split-into-children";
      } else if (task.variant === "series:20" || task === retained || task.variant.startsWith("single:")) {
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
    const empty = task.scopeKey === "symbol:FUND" && ["statements", "options"].includes(task.dataset);
    const req = task.request;
    await saveYahooCapture({ runId, task, status: ["unsupported","metadata-only"].includes(terminal) ? "limited" : "complete",
      terminal: empty ? "empty" : terminal,
      capture: { ...body, id: task.taskKey, taskKey: task.taskKey, dataset: task.dataset, scopeKey: task.scopeKey, variant: task.variant,
        method: req.method, host: req.host, path: req.path, query: canonicalQuery(req.query), body: JSON.stringify(req.body) ?? null,
        status: http, fetchedAt: new Date(now).toISOString(), error: null, dynamic: false,
        byteLength: Buffer.byteLength(body.bodyText), digest: createHash("sha256").update(body.bodyText).digest("hex") } });
  }
  await finishYahooRun(runId, "success");
  if (fault === "accounting") conn.db.prepare("UPDATE yahoo_runs SET requests_used=requests_used+1 WHERE id=?").run(runId);
  const damage: Record<string, string> = {
    integer: "UPDATE yahoo_leaves SET value_text='900719925474099312344' WHERE value_text='900719925474099312345'",
    expiryLeaves: "DELETE FROM yahoo_leaves WHERE dataset='options' AND variant LIKE 'expiry:%'",
    screenLeaves: "DELETE FROM yahoo_leaves WHERE dataset='screener' AND variant='custom:region:b:0'",
    page: "DELETE FROM yahoo_leaves WHERE variant='1m:regular:w1'",
    revenue: "DELETE FROM yahoo_leaves WHERE pointer LIKE '%/EQ2CG_3M/%/raw'",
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
        meta:{type:[key],symbol:[symbol]},[key]:[{asOfDate:"2024-12-31",periodType:key.split("_")[1],reportedValue:{raw:1}}]
      }))}});
      if (u.pathname.includes("quoteSummary")) return Response.json({quoteSummary:{result:[{price:{symbol,regularMarketPrice:1}}]}});
      const p = Number(u.searchParams.get("period1"));
      return Response.json({chart:{result:[{meta:{symbol},timestamp:process.env.CASE==="empty"?[]:[p + (process.env.CASE==="mismatch" && ++charts % 2 === 0 ? 60 : 0)],indicators:{quote:[{close:[1]}]}}]}});
    };
    await import("./scripts/verify-yahoo-matrix.ts");
  `;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code],
    { cwd: root, encoding: "utf8", env: { ...process.env, CASE: mode, YAHOO_STOCK_MCP_REQUEST_DELAY_MS: "0" }, timeout: 15000 });
  assert.ok(child.stdout, child.stderr);
  return { status: child.status, report: JSON.parse(child.stdout) };
}

try {
  const mixed = await verify("mixed");
  assert.equal(mixed.exitCode, 2, JSON.stringify(mixed.blockers));
  assert.equal(mixed.symbols.ABC.coreCaptured, 994);
  // Batch 2 already includes the empty legacy annual revenue. Only the quarterly legacy key remains.
  assert.equal(mixed.symbols.ABC.withFiniteValues, 1143 - 51 - 55 - 55 - 1);
  const failures: string[] = [];
  for (const [fault, reason] of Object.entries({
    expiryLeaves: /options.*leaf mismatch/i, screenLeaves: /screener.*leaf mismatch/i,
    accounting: /request accounting/i, integer: /leaf/i, page: /leaf/i, revenue: /leaf/i, coverage: /coverage/i, body: /digest/i,
    catalog: /symbol:FUND.*lookup/, expiry: /expir/i, members: /AAA|unique/i, shell: /shell|empty/i,
    EQ2CG_12M: /revenue.*12M/i, EQ2CG_3M: /revenue.*3M/i,
  })) {
    const r = await verify(fault);
    if (r.exitCode !== 1 || !reason.test(r.blockers.join("\n"))) failures.push(fault + " " + JSON.stringify(r.blockers.slice(0, 3)));
  }
  const good = await verify("");
  if (good.exitCode !== 0 || !(good.mcp?.historyPages > 1 && good.mcp?.payloadPages > good.mcp?.captures))
    failures.push("positive replay " + JSON.stringify(good.blockers.slice(0, 5)));
  const valid = matrix("valid");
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
