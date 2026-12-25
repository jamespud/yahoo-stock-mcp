import "./offline-providers.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runWithInvestingRequestHandler } from "../src/providers/investing.js";
import type { Capture, Manifest, YahooTask } from "../src/providers/yahoo-contracts.js";
import { execute } from "../src/services/yahoo-command.js";
import { runYahooFull } from "../src/services/yahoo-full.service.js";
import { rememberSelection, resolveTargets, syncCompatibility } from "../src/services/yahoo-sync-mode.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";

function sandbox(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "scope-contract-"));
  const path = join(root, "test.db");
  const previous = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = path;
  t.after(() => {
    closeStorageBackend();
    if (previous === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return path;
}

async function database(t: TestContext) {
  const conn = openDatabase(sandbox(t));
  applySqliteMigrations(conn);
  conn.close();
  return sqliteDatabase();
}

function response(task: YahooTask, payload: unknown, status = 200): Capture {
  const bodyText = JSON.stringify(payload);
  return {
    ...task, ...task.request, id: randomUUID(), body: JSON.stringify(task.request.body) ?? null,
    query: Object.fromEntries(Object.entries(task.request.query ?? {}).map(([k, v]) => [k, String(v)])),
    fetchedAt: new Date().toISOString(), status, contentType: "application/json",
    byteLength: Buffer.byteLength(bodyText), digest: createHash("sha256").update(bodyText).digest("hex"),
    bodyText, leaves: [], redactedPaths: [], dynamic: task.dynamic ?? false, error: null,
  };
}

const symbol = { symbols: ["AAPL"] };
const universe = { universe: ["US"] };
const invalid: Manifest[] = [
  { ...symbol, datasets: [] },
  { ...symbol, datasets: ["quote", "unknown"] },
  { ...symbol, datasets: ["quote", "options"], depth: 1 },
  { ...symbol, datasets: ["quote", "discovery"], includeDiscovery: false },
  { ...symbol, datasets: ["quote", "chart"], from: "2999-01-01" },
  { ...symbol, datasets: ["quote", "stream"] },
  { ...symbol, datasets: ["quote", "stream"], streamSeconds: 5, depth: 3 },
  { ...symbol, datasets: ["quote"], streamSeconds: 5 },
  { ...symbol, regions: ["US"], datasets: ["market", "quote", "financials"], depth: 1 },
  { ...universe, datasets: ["unknown"] },
  { ...universe, datasets: ["quote"], depth: 0 },
  { ...universe, datasets: ["screener", "options"], depth: 2 },
  { ...universe, datasets: ["stream"] },
  { regions: ["US"], streamSeconds: 10 },
  { probeMarkets: ["US"], datasets: ["unknown"] },
];
for (const manifest of invalid) {
  test("reject impossible selection " + JSON.stringify(manifest), async () => {
    await assert.rejects(execute(manifest, { dryRun: true }), /dataset|stream/i);
  });
}

test("a valid sibling cannot hide an impossible requirement before dispatch", async t => {
  const db = await database(t);
  const transport = { async capture() { throw Error("unexpected dispatch"); } };
  await assert.rejects(execute({ ...symbol, ...universe, datasets: ["quote", "options"], depth: 1 },
    { transport }), /options/);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_runs").get().n, 0);
});

test("mixed selectors bind to applicable scopes and universe member work stays deferred", async () => {
  const planned = await execute({
    ...symbol, regions: ["JP"], ...universe, datasets: ["market", "quotes", "bars", "profile"], depth: 1,
  }, { dryRun: true });
  assert.equal(planned.exitCode, 0);
  assert.equal((planned.byDataset as Record<string, number>).quote, 1);
  assert.equal((planned.byDataset as Record<string, number>).chart, 1);
  const stream = await execute({ ...universe, datasets: ["stream"], streamSeconds: 5 }, { dryRun: true });
  assert.deepEqual(stream.byDataset, { screener: 1 });
});

test("empty universe cannot fulfill a member quote request on capture or resume", async t => {
  await database(t);
  const transport = { async capture(task: YahooTask) {
    return response(task, { finance: { result: [{ rawCriteria: task.request.body, total: 0, start: 0, quotes: [] }] } });
  } };
  const first = await execute({ ...universe, datasets: ["quote"] }, { transport });
  for (const result of [first, await execute({ resume: first.id }, { transport })]) {
    assert.equal(result.exitCode, 2);
    assert.equal(result.report?.status, "limited");
    assert.match(result.report!.issues.join(" "), /empty|no .*member/i);
  }
});

test("case variants share one canonical quote scope and a replayable standard projection", async t => {
  const db = await database(t);
  const transport = { async capture(task: YahooTask) {
    return response(task, { quoteResponse: { result: [{ symbol: "AAPL", regularMarketPrice: 42 }] } });
  } };
  const first = await execute({ symbols: ["aapl", "AAPL"], datasets: ["quote"], outputs: ["standard"] }, { transport });
  assert.equal(first.exitCode, 0, JSON.stringify(first.parts));
  assert.equal((await execute({ resume: first.id }, { transport })).exitCode, 0);
  assert.deepEqual(db.prepare("SELECT scope_key FROM yahoo_captures").all().map((row: any) => row.scope_key), ["symbol:AAPL"]);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_projection_receipts").get().n, 1);
});

test("explicit CLI strategies select Yahoo capture without creating a database for preview", t => {
  const path = sandbox(t);
  for (const strategy of ["exhaustive", "full", "incremental"]) {
    const cli = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "sync", "--symbol", "aapl",
      "--strategy", strategy, "--dry-run"], { encoding: "utf8", timeout: 15_000 });
    assert.equal(cli.status, 0, cli.stderr);
    const plan = JSON.parse(cli.stdout);
    assert.equal(plan.manifest.strategy, strategy);
    assert.deepEqual(plan.manifest.symbols, ["AAPL"]);
    assert.equal(existsSync(path), false);
  }
});

test("a real CLI strategy request does not bootstrap a missing database", t => {
  const path = sandbox(t);
  const cli = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "sync", "--symbol", "NEW",
    "--strategy", "incremental"], { encoding: "utf8", timeout: 15_000 });
  assert.equal(cli.status, 1);
  assert.equal(existsSync(path), false);
});

test("resuming a previously frozen lowercase run uses its exact archived key", async t => {
  const db = await database(t);
  const transport = { async capture(task: YahooTask) {
    return response(task, { quoteResponse: { result: [{ symbol: "AAPL", regularMarketPrice: 42 }] } });
  } };
  const run = await runYahooFull({ symbols: ["aapl"], datasets: ["quote"], outputs: ["standard"] }, { transport });
  const resumed = await execute({ resume: run.runId }, { transport });
  assert.equal(resumed.exitCode, 0, JSON.stringify(resumed.parts));
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_captures").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_projection_receipts").get().n, 1);
});

test("compatibility sync projects a frozen lowercase Yahoo alias for a registered target", async t => {
  const db = await database(t);
  db.exec("INSERT INTO instruments(id,symbol,yahoo_symbol) VALUES(1,'LOCAL','aapl')");
  const transport = { async capture(task: YahooTask) {
    return response(task, { quoteResponse: { result: [{ symbol: "AAPL", regularMarketPrice: 42 }] } });
  } };
  const run = await runYahooFull({ symbols: ["aapl"], datasets: ["quote"] }, { transport });
  const targets = resolveTargets(process.env.YAHOO_STOCK_MCP_SQLITE_PATH, ["local"], "all");
  await rememberSelection(targets, { id: run.runId, full: false });
  const result = await runWithInvestingRequestHandler(async () => ({ status: 403, text: "offline" }),
    () => syncCompatibility(run, false));
  assert.equal(result.results[0].projection?.status, "complete");
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_projection_receipts").get().n, 1);
});

test("probe resume returns only its own status and cumulative progress despite a failed sibling", async t => {
  const db = await database(t);
  const transport = { async capture(task: YahooTask) {
    if (task.dataset !== "probe") return response(task, { quoteResponse: { result: [{ symbol: "OTHER", regularMarketPrice: 42 }] } });
    if (task.variant === "market-summary")
      return response(task, { marketSummaryResponse: { result: [{ symbol: "^GSPC", regularMarketPrice: 42 }] } });
    return response(task, {}, 403);
  } };
  const group = await execute({ ...symbol, probeMarkets: ["US"], datasets: ["quote"] }, { transport });
  assert.equal(group.exitCode, 1);
  const probeId = db.prepare("SELECT run_id FROM yahoo_scope_results WHERE kind='probe'").get().run_id;
  const result = await execute({ resume: probeId }, { transport });
  assert.equal(result.id, probeId);
  assert.equal(result.exitCode, 2);
  assert.equal(result.status, "limited");
  assert.deepEqual(result.parts.map(part => part.id), [probeId]);
  assert.equal(result.parts[0].scopeKey, "probe:US");
  assert.equal(result.parts[0].completedPrefix, 1);
  assert.equal(result.parts[0].requestsUsed, 11);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_captures").get().n, 1);
});

test("resuming a probe by child id cannot raise the parent ceiling", async t => {
  const db = await database(t);
  const transport = { async capture(task: YahooTask) {
    return response(task, { marketSummaryResponse: { result: [{ symbol: "^GSPC", regularMarketPrice: 42 }] } });
  } };
  const group = await execute({ probeMarkets: ["US", "JP"], maxRequests: 1 }, { transport });
  const child = db.prepare("SELECT run_id FROM yahoo_scope_results WHERE key='probe:US'").get().run_id;
  const stopped = await execute({ resume: child }, { transport, maxRequests: 9 });
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_budget_attempts").get().n, 1);
  assert.equal(stopped.resumeId, child);
  assert.equal(stopped.status, "paused");
  assert.equal(stopped.parts[0].requestsUsed, 0);
  assert.equal(group.resumeId, group.id);
});
