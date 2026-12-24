import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { makeTask } from "../src/providers/yahoo-contracts.js";
import { flattenResponseText } from "../src/providers/yahoo-transport.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend } from "../src/storage/sqlite.js";
import * as storage from "../src/storage/yahoo-full.js";

const task = makeTask({
  dataset: "quote", scopeKey: "symbol:AAPL", variant: "regular",
  request: { method: "GET", host: "query1.finance.yahoo.com", path: "/v7/finance/quote" },
});

async function seed(now: string) {
  const { id } = await storage.createYahooRun({
    manifest: { symbols: ["AAPL"] }, catalogVersion: "test", tasks: [task], now,
  });
  const body = flattenResponseText('{"a|b":11,"c":12,"d":13}', "application/json");
  await storage.saveYahooCapture({
    runId: id, task, status: "complete", terminal: "complete",
    capture: {
      ...body, id: "capture", taskKey: task.taskKey, dataset: task.dataset,
      scopeKey: task.scopeKey, variant: task.variant, method: task.request.method,
      host: task.request.host, path: task.request.path, query: {}, body: null,
      fetchedAt: now, status: 200, byteLength: Buffer.byteLength(body.bodyText),
      digest: "fixture", dynamic: false, error: null,
    },
  });
  return id;
}

if (process.send && process.argv[2] === "--contend") {
  // Keep the winner alive until the parent simulates a crash.
  process.on("disconnect", () => process.exit(0));
  try {
    const owner = await storage.acquireYahooRun(process.argv[3]);
    process.send({ owner });
  } catch (error) {
    process.send({ error: String(error) });
  }
} else {
  const dir = mkdtempSync(join(tmpdir(), "yahoo-storage-guards-"));
  after(() => {
    closeStorageBackend();
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, "guards.db");
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = file;
  const conn = openDatabase(file);
  try {
    applySqliteMigrations(conn);
  } finally {
    conn.close();
  }
  const first = await seed("2026-12-01T00:00:00Z");
  const query = { dataset: "quote", limit: 1 };
  const { nextCursor: cursor } = await storage.queryYahooLeaves(query);
  assert.ok(cursor);
  const second = await seed("2026-12-02T00:00:00Z");

  test("history stays on the original run after latest changes, even with a new page size", async () => {
    assert.equal((await storage.queryYahooLeaves(query)).rows[0].runId, second);
    const page = await storage.queryYahooLeaves({ ...query, cursor, limit: 2 });
    assert.deepEqual(page.rows.map(r => [r.runId, r.pointer]), [[first, "/c"], [first, "/d"]]);
    assert.equal(page.nextCursor, null);
  });

  test("history rejects cross-run and cross-filter reuse, including matching subsets", async () => {
    for (const change of [
      { dataset: "summary" }, { runId: second }, { dataset: undefined }, { scopeKey: task.scopeKey },
      { variant: task.variant }, { captureId: "capture" }, { valueType: "number" },
      { pathPrefix: "/" }, { pathContains: "/" }, { valueContains: "1" },
    ]) {
      await assert.rejects(storage.queryYahooLeaves({ ...query, runId: first, cursor, ...change }),
        /cursor/i, JSON.stringify(change));
    }
  });

  test("history rejects old, malformed and stale-version cursors", async () => {
    for (const invalid of ["capture|/a|b", "", cursor + "!"]) {
      await assert.rejects(storage.queryYahooLeaves({ ...query, runId: first, cursor: invalid }), /cursor/i);
    }
    const db = await storage.databaseHandleForYahoo();
    db.prepare("UPDATE yahoo_runs SET catalog_version = 'changed' WHERE id = ?").run(first);
    await assert.rejects(storage.queryYahooLeaves({ ...query, runId: first, cursor }), /cursor/i);
  });

  test("Retry-After is durable, isolated per run and can be cleared", async () => {
    assert.equal(await storage.getYahooRetryAt(first), 0);
    const deadline = Date.now() + 120_000;
    await storage.setYahooRetryAt(first, deadline);
    closeStorageBackend();
    assert.equal(await storage.getYahooRetryAt(first), deadline);
    assert.equal(await storage.getYahooRetryAt(second), 0);
    await storage.setYahooRetryAt(first, 0);
    assert.equal(await storage.getYahooRetryAt(first), 0);
  });

  test("missing runs cannot be claimed or silently lose a retry deadline", async () => {
    await assert.rejects(storage.acquireYahooRun("missing"), /not found/i);
    await assert.rejects(storage.getYahooRetryAt("missing"), /not found/i);
    await assert.rejects(storage.setYahooRetryAt("missing", 100), /not found/i);
  });

  test("invalid retry deadlines cannot overwrite a saved deadline", async () => {
    await storage.setYahooRetryAt(second, 123);
    for (const bad of [-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(storage.setYahooRetryAt(second, bad), /retry/i);
    }
    assert.equal(await storage.getYahooRetryAt(second), 123);
  });

  test("only one process owns a run, crash permits takeover, stale releases cannot unlock", async () => {
    const workers = [1, 2].map(() => fork(new URL(import.meta.url), ["--contend", first], {
      execArgv: ["--import", "tsx"],
    }));
    const exits = workers.map(child => once(child, "exit"));
    let stale: string;
    try {
      const results = await Promise.all(workers.map(async child => {
        const [message] = await once(child, "message", { signal: AbortSignal.timeout(10_000) });
        return message;
      }));
      const winners = results.filter(r => r.owner);
      assert.equal(winners.length, 1, JSON.stringify(results));
      assert.match(results.find(r => r.error).error, /yahoo run already/i);
      stale = winners[0].owner;
      await storage.releaseYahooRun(first, "wrong owner");
      await assert.rejects(storage.acquireYahooRun(first), /yahoo run already/i);
      const other = await storage.acquireYahooRun(second);
      await storage.releaseYahooRun(second, other);
    } finally {
      for (const child of workers) child.kill("SIGKILL");
      await Promise.all(exits);
    }
    const owner = await storage.acquireYahooRun(first);
    assert.notEqual(owner, stale);
    await storage.releaseYahooRun(first, stale);
    await assert.rejects(storage.acquireYahooRun(first), /yahoo run already/i);
    await storage.releaseYahooRun(first, owner);
    const next = await storage.acquireYahooRun(first);
    assert.notEqual(next, owner);
    await storage.releaseYahooRun(first, next);
  });

  test("a reused Linux PID does not strand a run", {
    skip: process.platform !== "linux" || !existsSync("/proc/self/stat"),
  }, async () => {
    await storage.acquireYahooRun(first);
    const unrelated = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
    const exit = once(unrelated, "exit");
    try {
      await once(unrelated, "spawn");
      // Simulate an abandoned claim whose PID now belongs to a different process.
      const db = await storage.databaseHandleForYahoo();
      db.prepare("UPDATE yahoo_runs SET owner_pid = ? WHERE id = ?").run(unrelated.pid, first);
      const owner = await storage.acquireYahooRun(first);
      await storage.releaseYahooRun(first, owner);
    } finally {
      unrelated.kill();
      await exit;
    }
  });
}
