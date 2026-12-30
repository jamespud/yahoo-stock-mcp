/**
 * C6: real MCP-layer integration over stdio, on SQLite.
 *
 * Spawns the actual server process, speaks JSON-RPC on its stdin/stdout, and checks tool
 * discovery, argument validation, a real tool call, result serialization and error handling.
 * No provider network is involved — the database is seeded directly.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../src/package-meta.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsxBin = resolve(root, "node_modules/.bin/tsx" + (process.platform === "win32" ? ".cmd" : ""));
const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-stock-mcp-mcp-"));
const dbPath = resolve(tmp, "mcp.db");

const setup = openDatabase(dbPath);
applySqliteMigrations(setup);
setup.db.exec(`
  INSERT INTO instruments (symbol, name, exchange, currency, yahoo_symbol)
    VALUES ('ZZZ', 'Zed Corp', 'NMS', 'USD', 'ZZZ.Y');
  INSERT INTO daily_bars (instrument_id, trade_date, open, high, low, close, adj_close, volume, source)
    VALUES (1, '2026-08-03', '10.0000', '11.0000', '9.5000', '10.5000', '10.2500', 1000, 'yahoo');
  INSERT INTO ratios (instrument_id, metric, as_of, value, source)
    VALUES (1, 'pe', '2026-08-03', '22.500000', 'yahoo');
`);
setup.close();

const EXPECTED_TOOLS = [
  "get_yahoo_details", "sync_provider", "get_provider_data", "compare_providers",
  "search_symbol", "get_quote", "get_bars", "get_profile", "get_financials", "get_ratios",
  "get_dividends", "get_analyst_forecast", "get_earnings", "get_holders", "get_news",
  "get_options", "get_company_events", "get_insider_transactions", "get_analyst_actions",
  "get_earnings_trend", "get_recommendation_trend", "get_fund_holders", "get_short_interest",
  "get_holder_breakdown", "get_intraday_bars", "get_indicators", "list_indicators",
  "sync_yahoo", "get_yahoo_coverage", "get_yahoo_history", "get_yahoo_payload", "get_yahoo_catalog", "get_yahoo_series",
];

let failures = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err: any) {
    failures++;
    console.error(`FAIL  ${name}\n      ${err?.message ?? String(err)}`);
  }
}

const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [tsxBin, resolve(root, "src/cli.ts"), "server"], {
  cwd: root,
  env: {
    ...process.env,
    NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(`
      const { createRequire } = await import("node:module");
      // A misspelled replay argument must never reach the live Investing transport.
      const { default: net } = await import("node:net");
      net.connect = () => { throw new Error("Unexpected network access in MCP test"); };
      createRequire(process.cwd() + "/package.json")("undici").fetch = async () => new Response('{"value":42}', {
        headers: { "set-cookie": "sample=1", "content-type": "application/json" }
      });
    `),
    YAHOO_STOCK_MCP_REQUEST_DELAY_MS: "0",
    YAHOO_STOCK_MCP_SQLITE_PATH: dbPath,
    YAHOO_STOCK_MCP_DATABASE_URL: "",
    YAHOO_STOCK_MCP_DB_HOST: "",
  },
});

const pending = new Map<number, (value: any) => void>();
const rl = readline.createInterface({ input: child.stdout });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return; // non-protocol chatter
  }
  const resolvePending = pending.get(msg.id);
  if (resolvePending) {
    pending.delete(msg.id);
    resolvePending(msg);
  }
});

let nextId = 1;
function request(method: string, params?: unknown): Promise<any> {
  const id = nextId++;
  const promise = new Promise<any>((res, rej) => {
    pending.set(id, res);
    setTimeout(() => rej(new Error(`timeout waiting for ${method}`)), 30_000).unref();
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return promise;
}
function notify(method: string, params?: unknown): void {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}

try {
  const init = await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "c6-test", version: "1.0.0" },
  });
  notify("notifications/initialized");

  check("initialize reports the server identity", () => {
    assert.equal(init.result?.serverInfo?.name, PACKAGE_NAME);
    assert.equal(init.result?.serverInfo?.version, PACKAGE_VERSION);
  });

  const listed = await request("tools/list", {});
  const tools: any[] = listed.result?.tools ?? [];

  check("tools/list exposes the full tool surface", () => {
    const names = tools.map((t) => t.name);
    for (const expected of EXPECTED_TOOLS) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }
  });

  check("every tool advertises an input schema", () => {
    for (const tool of tools) {
      assert.equal(typeof tool.description, "string", `${tool.name} description`);
      assert.ok(tool.inputSchema, `${tool.name} inputSchema`);
    }
  });

  const snapshot = { dataset: "snapshot", symbol: "ZZZ" };
  for (const [name, args, unknown] of [
    ["sync_provider", snapshot, "replaySnapshotID"],
    ["sync_provider", { ...snapshot, replaySnapshotId: 1 }, "extra"],
    ["get_provider_data", { ...snapshot, view: "history" }, "snapshotID"],
    ["get_yahoo_details", { symbol: "ZZZ", runId: "test", view: "earnings" }, "extra"],
    ["compare_providers", { symbol: "ZZZ", metric: "revenue", period: "ANNUAL" }, "snapshotID"],
  ] as const) {
    const response = await request("tools/call", { name, arguments: { ...args, [unknown]: 1 } });
    check(`${name} rejects unknown argument ${unknown}`, () => {
      assert.equal(response.result?.isError, true);
      assert.match(response.result.content[0].text, /Unrecognized key/i);
      assert.ok(response.result.content[0].text.includes(unknown));
    });
  }

  const replay = await request("tools/call", {
    name: "sync_provider", arguments: { ...snapshot, replaySnapshotId: 1 }
  });
  check("sync_provider routes replaySnapshotId to the offline snapshot lookup", () => {
    assert.equal(replay.result?.isError, true);
    assert.match(replay.result.content[0].text, /Only the newest Investing snapshot/);
  });

  const archived = await request("tools/call", {
    name: "get_provider_data", arguments: { dataset: "snapshot", symbol: "ZZZ", view: "history" }
  });
  check("provider history uses local storage before the first snapshot", () => {
    assert.ok(!archived.error && !archived.result.isError);
    assert.deepEqual(JSON.parse(archived.result.content[0].text).rows, []);
  });
  const badRange = await request("tools/call", {
    name: "sync_provider", arguments: { dataset: "splits", from: "2026-12-01", to: "2026-11-01" }
  });
  check("invalid supplement window fails before network access", () => {
    assert.equal(badRange.result.isError, true);
    assert.match(badRange.result.content[0].text, /from < to/);
  });

  const series = (args: unknown) => request("tools/call", { name: "get_yahoo_series", arguments: args });
  for (const filters of [
    {}, { view: "fields", symbol: "ZZZ.Y", key: "EQT07_12M", offset: 0, limit: 1 },
    { view: "templates", limit: 500 }, { view: "capabilities" },
  ]) {
    const page = await series(filters);
    check(`get_yahoo_series returns an empty ${filters.view ?? "observations"} page before any run`, () => {
      assert.ok(!page.error && !page.result.isError, JSON.stringify(page));
      assert.deepEqual(JSON.parse(page.result.content[0].text), {
        runId: null, view: filters.view ?? "observations", rows: [], nextOffset: null,
      });
    });
  }
  for (const filters of [{ view: "unknown" }, { limit: 0 }, { limit: 501 }, { limit: 1.5 }, { offset: -1 }]) {
    const badPage = await series(filters);
    check(`get_yahoo_series rejects ${JSON.stringify(filters)}`, () => {
      assert.ok(badPage.error || badPage.result?.isError);
    });
  }

  const yahoo = (args: unknown) => request("tools/call", { name: "sync_yahoo", arguments: args });
  const manifest = { symbols: ["ZZZ"], includeDiscovery: false, maxRequests: 4, maxBytes: 10000 };
  const limits = { maxRequests: 1, maxBytes: 1 };
  const plan = await yahoo({ manifest, dryRun: true, ...limits });
  check("dry-run reflects top-level Yahoo limits before first execution", () => {
    assert.deepEqual(JSON.parse(plan.result.content[0].text).manifest, {
      ...manifest, ...limits, symbols: ["ZZZ.Y"], strategy: "full",
    });
  });
  for (const [strategy, args] of [
    ["incremental", { manifest: { ...manifest, strategy: "incremental" } }],
    ["exhaustive", { manifest: { ...manifest, strategy: "full" }, strategy: "exhaustive" }],
  ] as const) {
    const preview = await yahoo({ ...args, dryRun: true });
    check(`sync_yahoo dry-run respects ${strategy} strategy`, () => {
      assert.ok(!preview.error && !preview.result.isError, JSON.stringify(preview));
      assert.equal(JSON.parse(preview.result.content[0].text).manifest.strategy, strategy);
    });
  }
  const invalidStrategy = await yahoo({ manifest, dryRun: true, strategy: "fast" });
  check("sync_yahoo rejects an unknown strategy", () => assert.ok(invalidStrategy.result?.isError || invalidStrategy.error));
  const screens = await yahoo({ manifest: { screens: ["day_gainers"] }, dryRun: true });
  check("sync_yahoo accepts preset screen IDs", () => {
    assert.ok(!screens.error && !screens.result.isError, JSON.stringify(screens));
    const data = JSON.parse(screens.result.content[0].text);
    assert.deepEqual(data.manifest.screens, ["day_gainers"]);
    assert.ok(data.knownRequests > 0);
  });
  const invalid = await yahoo({ resume: "no-run", dryRun: true });
  check("resume cannot bypass dry-run", () => assert.ok(invalid.result?.isError || invalid.error));
  const first = await yahoo({ manifest, strategy: "exhaustive", ...limits });
  const report = JSON.parse(first.result.content[0].text);
  check("first sync_yahoo slice persists both overriding limits and pauses", () => {
    assert.equal(report.status, "paused");
    assert.equal(report.requestsUsed, 1);
    const conn = openDatabase(dbPath);
    try {
      const run = conn.db.prepare("SELECT max_requests, max_bytes FROM yahoo_runs WHERE id=?").get(report.runId);
      const stored = conn.db.prepare("SELECT manifest_json FROM yahoo_runs WHERE id=?").get(report.runId);
      const saved = JSON.parse(String(stored?.manifest_json));
      assert.deepEqual(saved.symbols, ["ZZZ.Y"]);
      assert.equal(saved.strategy, "exhaustive");
      assert.equal(run?.max_requests, 1);
      assert.equal(run?.max_bytes, 1);
      assert.equal(conn.db.prepare("SELECT COUNT(*) n FROM yahoo_runs").get()?.n, 1);
    } finally {
      conn.close();
    }
  });

  const { runId } = report;
  const changed = await yahoo({ resume: runId, strategy: "incremental" });
  check("sync_yahoo cannot change strategy on resume", () => {
    assert.ok(changed.result?.isError || changed.error, JSON.stringify(changed));
  });
  const selected = await series({ runId, view: "observations", symbol: "ZZZ.Y", key: "EQT07_12M" });
  check("get_yahoo_series reads a specific run after a paused sync", () => {
    assert.ok(!selected.error && !selected.result.isError, JSON.stringify(selected));
    assert.deepEqual(JSON.parse(selected.result.content[0].text), {
      runId, view: "observations", rows: [], nextOffset: null,
    });
  });

  const seed = openDatabase(dbPath);
  try {
    const insert = seed.db.prepare(`INSERT INTO yahoo_field_capabilities
      (run_id, symbol, series_key, status, checked_at, http_status) VALUES (?, ?, ?, ?, '2026-12-24', 200)`);
    insert.run(runId, "ZZZ.Y", "EQT07_12M", "verified");
    insert.run(runId, "ZZZ.Y", "EQT07_3M", "metadata_only");
    insert.run(runId, "OTHER", "EQT07_12M", "metadata_only");
  } finally {
    seed.close();
  }
  const filters = { runId, view: "capabilities", symbol: "ZZZ.Y" };
  const firstPage = await series({ ...filters, limit: 1 });
  const lastPage = await series({ ...filters, offset: 1, limit: 1 });
  const filtered = await series({ ...filters, key: "EQT07_12M" });
  check("get_yahoo_series filters and paginates stored capabilities", () => {
    const [start, end, exact] = [firstPage, lastPage, filtered].map(page => JSON.parse(page.result.content[0].text));
    assert.equal(start.nextOffset, 1);
    assert.equal(end.nextOffset, null);
    assert.deepEqual([...start.rows, ...end.rows].map(row => row.status).sort(), ["metadata_only", "verified"]);
    assert.deepEqual(exact.rows.map((row: any) => row.status), ["verified"]);
  });

  const legacy = tools.find(t => t.name === "sync_stock");
  check("sync_stock keeps its original arguments", () => {
    assert.deepEqual(Object.keys(legacy.inputSchema.properties).sort(), ["intraday", "mode", "symbol"]);
  });

  const quote = await request("tools/call", { name: "get_quote", arguments: { symbol: "ZZZ" } });
  check("tools/call returns serializable SQLite data", () => {
    assert.ok(!quote.error, JSON.stringify(quote.error));
    const text = quote.result?.content?.[0]?.text;
    assert.equal(typeof text, "string", "tool result is text content");
    const payload = JSON.parse(text);
    assert.equal(payload.symbol, "ZZZ");
    assert.equal(payload.latestBar.close, "10.5000", "DECIMAL serializes as an exact string");
    assert.equal(typeof payload.latestBar.volume, "number");
  });

  const missing = await request("tools/call", { name: "get_quote", arguments: { symbol: "NOPE" } });
  check("a tool call for unknown data returns a well-formed result", () => {
    assert.ok(!missing.error, "unknown symbols are data, not protocol errors");
    assert.ok(missing.result?.content?.[0]?.text);
  });

  const bad = await request("tools/call", { name: "get_quote", arguments: {} });
  check("a tool call with invalid arguments is rejected", () => {
    assert.ok(bad.error || bad.result?.isError, "missing required argument must be an error");
  });

  const unknown = await request("tools/call", { name: "no_such_tool", arguments: {} });
  check("an unknown tool is rejected", () => {
    assert.ok(unknown.error || unknown.result?.isError, "unknown tool must not look like a success");
  });

  const unavailable = await request("tools/call", { name: "get_bars", arguments: { symbol: "ZZZ", source: "investing" } });
  check("explicit Investing bars never silently return Yahoo", () => {
    assert.equal(unavailable.result.isError, true);
    assert.match(unavailable.result.content[0].text, /No matching Investing daily/);
  });
  const bars = await request("tools/call", { name: "get_bars", arguments: { symbol: "ZZZ", limit: 1 } });
  check("argument values reach the tool", () => {
    const payload = JSON.parse(bars.result.content[0].text);
    const rows = Array.isArray(payload) ? payload : payload.bars;
    assert.equal(rows.length, 1, "limit=1 must be honoured");
  });
} finally {
  child.kill();
  rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\nmcp tests: ${failures} failure(s)`);
  process.exit(1);
}
console.log("\nmcp tests: all checks passed");
