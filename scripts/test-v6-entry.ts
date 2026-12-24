import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { execute, probe } from "../src/services/yahoo-command.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";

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

    const probeResult = await probe("US");
    assert.equal(probeResult.status, "unverified");
    assert.equal(probeResult.businessWrites, 0);
    const restricted = await probe("US", {
      transport: { capture: async () => { throw new Error("yahoo: crumb HTTP 403"); } } as any,
      maxRequests: 1,
    });
    assert.equal(restricted.status, "limited");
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
    const body = JSON.stringify({ quoteResponse: { result: [{ symbol: "AAPL", quoteType: "EQUITY" }] } });
    let sequence = 0;
    const transport = {
      capture: async (task: any) => ({
        id: `cap-${task.taskKey.slice(0, 8)}-${++sequence}`,
        taskKey: task.taskKey, dataset: task.dataset, scopeKey: task.scopeKey, variant: task.variant,
        method: task.request.method, host: task.request.host, path: task.request.path, query: task.request.query ?? {},
        body: task.request.body ?? null, fetchedAt: new Date().toISOString(), status: 200,
        contentType: "application/json", byteLength: Buffer.byteLength(body), digest: "fixture", bodyText: body,
        redactedPaths: [], leaves: [], dynamic: false, error: null,
      }),
    } as any;
    const result = await execute({ symbols: ["AAPL"], regions: ["US"], includeDiscovery: false, maxRequests: 2 }, { transport });
    assert.equal(result.exitCode, 2);
    assert.equal(result.parts.length, 2);
    assert.ok(result.id);
    assert.equal(new Set(result.parts.map((part) => part.id)).size, 2);
  } finally {
    await closeStorageBackend();
    if (previousDb === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previousDb;
    rmSync(tmp, { recursive: true, force: true });
  }
});
