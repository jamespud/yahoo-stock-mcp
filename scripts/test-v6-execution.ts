import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { execute } from "../src/services/yahoo-command.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { buildCatalogTasks } from "../src/providers/yahoo-catalog.js";
import type { YahooTask } from "../src/providers/yahoo-contracts.js";

import { calls, executionFixture, quotes, transport } from "./yahoo-execution-fixture.js";

let tmp: string;
let db: any;
beforeEach(async t => {
  ({tmp, db} = await executionFixture(t));
});

test("group shares a request ceiling and resumes with a raised budget", async () => {
  const first = await execute({ ...quotes, maxRequests: 1 }, { transport });
  assert.equal(calls.length, 1);
  assert.equal(first.exitCode, 2);
  assert.equal((await execute({ resume: first.id }, { transport })).exitCode, 2);
  assert.equal(calls.length, 1);
  const last = await execute({ resume: first.id }, { transport, maxRequests: 2 });
  assert.equal(last.exitCode, 0);
  assert.equal(new Set(calls).size, 2);
  assert.equal(calls.length, 2);
});
test("every child is recoverable before the first request", async () => {
  await assert.rejects(
    execute(quotes, {
      transport,
      onCreated: async () => {
        throw Error("stop");
      },
    }),
    /stop/,
  );
  const id = db.prepare("SELECT id FROM yahoo_scope_groups").get().id;
  assert.equal((await execute({ resume: id }, { transport })).exitCode, 0);
  assert.equal(calls.length, 2);
});
test("failed object or SQLite commit cannot publish or charge stored bytes", async () => {
  const manifest = { ...quotes, symbols: ["AAPL"] };
  for (const failure of ["file", "sql"]) {
    if (failure === "file") process.env.YAHOO_STOCK_MCP_OBJECT_ROOT = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else {
      delete process.env.YAHOO_STOCK_MCP_OBJECT_ROOT;
      db.exec("CREATE TRIGGER reject_capture BEFORE INSERT ON yahoo_captures BEGIN SELECT RAISE(ABORT,'fault'); END");
    }
    await assert.rejects(execute(manifest, { transport }), /ENOTDIR|fault/);
    assert.equal(db.prepare("SELECT count(*) n FROM yahoo_work_captures").get().n, 0);
    assert.equal(db.prepare("SELECT sum(bytes_used) n FROM yahoo_runs").get().n, 0);
    assert.equal(db.prepare("SELECT sum(stored_bytes) n FROM yahoo_budget_attempts").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM yahoo_work_claims WHERE released_at IS NULL").get().n, 0);
  }
  assert.equal(db.prepare("SELECT sum(requests_used) n FROM yahoo_runs").get().n, 2);
});
test("bounded stream lease includes the requested window", async () => {
  let clock = Date.UTC(2026, 11, 23);
  const r = await execute(
    { symbols: ["AAPL"], streamSeconds: 3600, datasets: ["stream"], includeDiscovery: false },
    {
      now: () => clock,
      streamCapture: async (symbol, { seconds }) => {
        const startedAt = new Date(clock).toISOString();
        clock += seconds * 1000;
        return {
          symbol,
          url: "wss://streamer.finance.yahoo.com/?version=2",
          requestedSeconds: seconds,
          connected: true,
          verified: false,
          startedAt,
          finishedAt: new Date(clock).toISOString(),
          frames: [],
          gaps: [],
          closeReason: "window-elapsed",
          errors: [],
        };
      },
    },
  );
  assert.equal(r.report?.captures, 1);
  assert.equal(r.exitCode, 2);
});
test("explicit probe failure propagates", async () => {
  const result = await execute(
    { probeMarkets: ["US"] },
    {
      transport: {
        capture: async () => {
          throw Error("failed");
        },
      } as any,
    },
  );
  assert.equal(result.exitCode, 1);
});
test("CLI uses the supplied backup and restore destinations", () => {
  mkdirSync(resolve(tmp, "source"));
  const source = openDatabase(resolve(tmp, "source", "archive.db"));
  applySqliteMigrations(source);
  source.db.exec("INSERT INTO instruments(symbol) VALUES ('AAPL')");
  source.close();
  writeFileSync(resolve(tmp, "source", "file"), "evidence");
  for (const args of [
    ["db:backup-yahoo", "--root", "source", "--target", "backup"],
    ["db:restore-yahoo", "--backup", "backup", "--target", "restored"],
  ]) {
    const result = spawnSync(
      process.execPath,
      ["--import", resolve("node_modules/tsx/dist/loader.mjs"), resolve("src/cli.ts"), ...args],
      { cwd: tmp, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(resolve(tmp, args[4], "file")));
    assert.ok(existsSync(resolve(tmp, args[4], "archive.db")));
  }
  const restored = openDatabase(resolve(tmp, "restored", "archive.db"));
  try {
    assert.equal(restored.db.prepare("SELECT symbol FROM instruments").get()?.symbol, "AAPL");
  } finally {
    restored.close();
  }
});
test("scheduled execution consumes a persistent slot", async () => {
  await execute({ ...quotes, symbols: ["AAPL"] }, { transport });
  assert.ok(db.prepare("SELECT slot FROM yahoo_scheduler_state WHERE id=1").get()?.slot > 0);
});
test("depth restricts actual symbol work and universe preserves membership prerequisites", () => {
  const tasks = (depth: 1 | 2 | 3) => buildCatalogTasks({ symbols: ["AAPL"], depth, includeDiscovery: false });
  assert.ok(tasks(1).some((t) => t.request.query?.interval === "1d"));
  assert.ok(!tasks(1).some((t) => ["series", "statements", "options"].includes(t.dataset)));
  assert.ok(tasks(2).some((t) => t.dataset === "statements"));
  assert.ok(!tasks(2).some((t) => t.dataset === "options"));
  assert.ok(tasks(3).some((t) => t.dataset === "options"));
  assert.ok(
    buildCatalogTasks({ universe: ["US"], datasets: ["quote"], depth: 1 }).some((t) => t.variant === "custom:region:0"),
  );
});

test("group bytes include previously completed children, and a paused run retains its budget", async () => {
  const first = await execute({ ...quotes, maxBytes: 90 }, { transport });
  assert.equal(first.exitCode, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_captures").get().n, 1);
  assert.equal((await execute({ resume: first.id }, { transport, maxBytes: 200 })).exitCode, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_captures").get().n, 2);
});
test("a probe cannot borrow an additional group request", async () => {
  const result = await execute({ probeMarkets: ["US", "JP"], maxRequests: 1 }, { transport });
  assert.equal(calls.length, 1);
  assert.notEqual(result.exitCode, 0);
});
test("scheduled foreground restarts reuse the prior id until a budget increase", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  const manifest = { regions: ["US"], datasets: ["market"], includeDiscovery: false };
  const a = await schedule(manifest, { maxRequests: 1, transport });
  // The quote-only fixture fails the market summary. Its pending siblings
  // must still resume with the same request ledger.
  assert.equal(a.exitCode, 1);
  assert.ok(a.report?.tasks.pending);
  assert.equal(db.prepare("SELECT resume_id FROM yahoo_schedules").get().resume_id, a.id);
  const b = await schedule(manifest, { maxRequests: 1, transport });
  assert.equal(a.id, b.id);
  assert.equal(calls.length, 1);
  const c = await schedule(manifest, { maxRequests: 2, transport });
  assert.equal(a.id, c.id);
  assert.equal(calls.length, 2);
});
test("universe seeds only proven equities and honors selected datasets", async () => {
  const t = {
    capture: async (task: YahooTask) => {
      if (task.dataset !== "screener") return transport.capture(task);
      const result = await transport.capture(task);
      const bodyText = JSON.stringify({
        finance: {
          result: [
            {
              total: 2,
              start: 0,
              quotes: [
                { symbol: "AAPL", quoteType: "EQUITY", exchange: "NMS", region: "US" },
                { symbol: "TEST_OP", quoteType: "OPTION", exchange: "OPR", region: "US" },
              ],
            },
          ],
        },
      });
      return {
        ...result,
        bodyText,
        byteLength: bodyText.length,
        digest: createHash("sha256").update(bodyText).digest("hex"),
      };
    },
  } as any;
  const report = await execute(
    { universe: ["US"], datasets: ["quote"], includeDiscovery: false, maxRequests: 4 },
    { transport: t },
  );
  assert.deepEqual(calls, ["universe:US", "symbol:AAPL"]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_series_plan").get().n, 0);
  assert.equal(report.exitCode, 2);
  assert.equal(
    db.prepare("SELECT count(*) n FROM yahoo_tasks WHERE dataset NOT IN ('screener','symbol-seed','quote')").get().n,
    0,
  );
  assert.equal(report.report?.screens?.[0].matched, 1);
  assert.equal(report.report?.screens?.[0].total, 2);
  assert.equal(report.report?.screens?.[0].memberComplete, false);
  assert.deepEqual(
    db
      .prepare("SELECT symbol,exchange FROM yahoo_members")
      .all()
      .map((r: any) => [r.symbol, r.exchange]),
    [["AAPL", "NMS"]],
  );
  // The same directory must still freeze a plan when financials are requested.
  const mixed = await execute(
    { universe: ["US"], datasets: ["quote", "financials"], includeDiscovery: false, maxRequests: 2 },
    { transport: t },
  );
  assert.ok(db.prepare("SELECT 1 FROM yahoo_series_plan WHERE run_id=? AND symbol='AAPL'").get(mixed.id));
});

test("equivalent market and universe requests share a response but retain both scope ledgers", async () => {
  const mock = {
    capture: async (task: YahooTask) => {
      const sample = await transport.capture(task);
      const bodyText = JSON.stringify({
        finance: {
          result: [
            { total: 1, start: 0, quotes: [{ symbol: "MSFT", exchange: "NMS", region: "US", quoteType: "EQUITY" }] },
          ],
        },
      });
      return {
        ...sample,
        bodyText,
        byteLength: bodyText.length,
        digest: createHash("sha256").update(bodyText).digest("hex"),
      };
    },
  } as any;
  const plan = {
    regions: ["US"],
    universe: ["US"],
    datasets: ["screener"],
    depth: 0 as const,
    includeDiscovery: false,
  };
  const result = await execute(
    { ...plan, maxRequests: buildCatalogTasks({ ...plan, universe: undefined }).length },
    { transport: mock },
  );
  const pages = buildCatalogTasks({ ...plan, universe: undefined }).length;
  assert.equal(calls.length, pages);
  assert.equal(result.reports?.[1].reusedCaptures, pages);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_captures").get().n, 2 * pages);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_work_consumers").get().n, 2 * pages);
});

test("one deadline bounds startup and all child requests", async () => {
  const result = await execute(quotes, {
    timeBudgetMs: 10,
    transport,
    onCreated: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
  });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(calls, []);
});

test("an interrupted capture-only transport spends its request", async () => {
  const abort = new AbortController();
  const result = await execute(
    { ...quotes, symbols: ["AAPL"], maxRequests: 1 },
    {
      signal: abort.signal,
      transport: {
        capture: async () => {
          abort.abort();
          throw Error("interrupted");
        },
      } as any,
    },
  );
  assert.equal(result.exitCode, 2);
  assert.equal(result.report?.requestsUsed, 1);
});

test("history pins the first commit boundary and advances even on an empty scan", async () => {
  const { queryYahooLeaves, saveYahooCapture } = await import("../src/storage/yahoo-full.js");
  const { flattenResponseText } = await import("../src/providers/yahoo-transport.js");
  const task = buildCatalogTasks({ ...quotes, symbols: ["AAPL"] })[0];
  const { id: runId } = await execute({ ...quotes, symbols: ["AAPL"] }, { transport });
  async function append(id: string, text: string, dataset = "quote") {
    const capture = await transport.capture(task);
    await saveYahooCapture({
      runId,
      task,
      status: "complete",
      terminal: "complete",
      capture: {
        ...capture,
        id,
        dataset,
        bodyText: text,
        byteLength: text.length,
        digest: createHash("sha256").update(text).digest("hex"),
        leaves: text ? flattenResponseText(text, "application/json").leaves : [],
      },
    });
  }
  const first = await queryYahooLeaves({ runId, limit: 1 });
  assert.ok(first.nextCursor);
  await append("zz-1", '{"append":12}');
  const second = await queryYahooLeaves({ runId, cursor: first.nextCursor! });
  assert.equal(second.rows.length, 1);
  assert.equal(second.nextCursor, null);
  await append("zz-2", "", "discovery-page");
  assert.deepEqual((await queryYahooLeaves({ runId, captureId: "zz-2" })).rows, []);
  const filtered = { runId, pathContains: "append", scanBytes: 1 };
  const empty = await queryYahooLeaves(filtered);
  assert.ok(empty.nextCursor);
  assert.deepEqual(empty.rows, []);
  const rest = await queryYahooLeaves({ ...filtered, cursor: empty.nextCursor! });
  assert.deepEqual(
    rest.rows.map((r) => r.text),
    ["12"],
  );
});

test("filtered explicit scopes fail before sending any requests", async () => {
  await assert.rejects(execute({ ...quotes, regions: ["US"] }, { transport }), /market:US/);
  assert.equal(calls.length, 0);
});
test("universe chart children inherit the market budget even without a region parameter", async () => {
  const { setBudgetLimit, attemptDay } = await import("../src/storage/yahoo-budget.js");
  setBudgetLimit(db, "market:JP:day:" + attemptDay(Date.now()), { maxRequests: 1 });
  const mock = {
    capture: async (task: YahooTask) => {
      const capture = await transport.capture(task);
      const bodyText = JSON.stringify({
        finance: {
          result: [
            { total: 1, start: 0, quotes: [{ symbol: "7203.T", region: "JP", exchange: "JPX", quoteType: "EQUITY" }] },
          ],
        },
      });
      return {
        ...capture,
        bodyText,
        byteLength: bodyText.length,
        digest: createHash("sha256").update(bodyText).digest("hex"),
      };
    },
  } as any;
  const r = await execute(
    { universe: ["JP"], depth: 1, datasets: ["chart"], includeDiscovery: false },
    { transport: mock },
  );
  assert.deepEqual(calls, ["universe:JP"]);
  assert.equal(r.status, "paused");
});
test("a scheduled ceiling survives a crash between creation and dispatch", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  for (const regions of [["US"], ["US", "JP"]]) {
    const manifest = { regions, datasets: ["market"], includeDiscovery: false };
    await assert.rejects(
      schedule(manifest, {
        transport,
        maxRequests: 1,
        onCreated: async () => {
          throw Error("stop");
        },
      }),
      /stop/,
    );
    const { resume_id } = db.prepare("SELECT resume_id FROM yahoo_schedules ORDER BY rowid DESC LIMIT 1").get();
    calls.length = 0;
    await execute({ resume: resume_id }, { transport });
    assert.equal(calls.length, 1);
  }
});
test("concurrent starts share the scheduled run and its ceiling", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  const run = () => schedule({ regions: ["JP"], includeDiscovery: false }, { maxRequests: 1, transport });
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(a.id, b.id);
  assert.equal(calls.length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_runs").get().n, 1);
});
test("budget refusal does not publish even an unreferenced gzip", async () => {
  const r = await execute({ ...quotes, symbols: ["AAPL"], maxBytes: 1 }, { transport });
  assert.equal(r.exitCode, 2);
  assert.ok(!existsSync(resolve(tmp, "test.db-objects", "objects")));
});
test("a child resume updates its group without rerunning siblings", async () => {
  const first = await execute({ ...quotes, maxRequests: 1 }, { transport });
  const child = first.reports!.find((r) => r.status === "paused")!.runId;
  await execute({ resume: first.id }, { maxRequests: 2, signal: AbortSignal.abort(), transport });
  const r = await execute({ resume: child }, { maxRequests: 2, transport });
  assert.equal(r.exitCode, 0);
  assert.equal(db.prepare("SELECT status FROM yahoo_scope_results WHERE run_id=?").get(child).status, "complete");
  assert.equal(calls.length, 2);
});
test("a foreground market cannot consume every slot while statements are due", async () => {
  await execute(
    {
      regions: ["US"],
      symbols: ["AAPL"],
      datasets: ["market", "statements"],
      includeDiscovery: false,
      maxRequests: 20,
    },
    { transport },
  );
  assert.ok(calls.slice(0, 10).some((k) => k === "symbol:AAPL"));
  assert.ok(calls.slice(10, 20).some((k) => k === "symbol:AAPL"));
});
test("probe children share the upstream cooldown and resume after the successful prefix", async () => {
  const { YahooCaptureTransport } = await import("../src/providers/yahoo-transport.js");
  const urls: string[] = [];
  const t = new YahooCaptureTransport({
    fetcher: async (url: any) => {
      urls.push(String(url));
      if (String(url).includes("marketSummary"))
        return Response.json({ marketSummaryResponse: { result: [{ symbol: "^DJI", regularMarketPrice: 3 }] } });
      return new Response("", { status: 429, headers: { "retry-after": "60" } });
    },
  });
  const result = await execute({ probeMarkets: ["US", "JP"], maxRequests: 6 }, { transport: t });
  assert.equal(urls.length, 2);
  assert.equal(result.exitCode, 2);
  assert.equal(result.status, "paused");
  const first = db.prepare("SELECT run_id FROM yahoo_scope_results WHERE key='probe:JP'").get();
  db.prepare("DELETE FROM yahoo_host_retry_at").run();
  await execute({ resume: first.run_id }, { transport: t });
  assert.equal(urls.length, 3);
  assert.match(urls[2], /markettime/);
});

test("an authentication 429 charges and cools only the authentication host", async () => {
  const { YahooCaptureTransport } = await import("../src/providers/yahoo-transport.js");
  const urls: string[] = [];
  const t = new YahooCaptureTransport({
    fetcher: async (url: any) => {
      urls.push(String(url));
      return new Response("", { status: 429, headers: { "retry-after": "60" } });
    },
  });
  const r = await execute(quotes, { transport: t });
  assert.equal(urls.length, 1);
  assert.equal(r.status, "paused");
  assert.equal(db.prepare("SELECT host FROM yahoo_budget_attempts").get().host, "fc.yahoo.com");
  assert.equal(db.prepare("SELECT host FROM yahoo_host_retry_at").get().host, "fc.yahoo.com");
  assert.ok(r.reports?.every((report) => report.retryAt));
});

test("a foreground schedule never renews a bounded subscription automatically", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  let windows = 0;
  const result = await schedule(
    { symbols: ["AAPL"], universe: ["US"], datasets: ["stream"], streamSeconds: 5, includeDiscovery: false },
    {
      transport: {
        capture: async (task: YahooTask) => {
          const capture = await transport.capture(task);
          const bodyText = JSON.stringify({
            finance: {
              result: [
                { total: 1, start: 0, quotes: [{ symbol: "SPY", quoteType: "ETF", exchange: "PCX", region: "US" }] },
              ],
            },
          });
          return {
            ...capture,
            bodyText,
            byteLength: bodyText.length,
            digest: createHash("sha256").update(bodyText).digest("hex"),
          };
        },
      },
      maxRequests: 10,
      signal: AbortSignal.timeout(2000),
      streamCapture: async (symbol, { seconds }) => {
        windows++;
        const startedAt = new Date().toISOString();
        return {
          symbol,
          url: "wss://streamer.finance.yahoo.com/?version=2",
          requestedSeconds: seconds,
          connected: true,
          verified: false,
          startedAt,
          finishedAt: new Date(Date.now() + seconds * 1000).toISOString(),
          frames: [],
          gaps: [],
          closeReason: "window-elapsed",
          errors: [],
        };
      },
    },
    2,
  );
  assert.notEqual(result.status, "paused", JSON.stringify(result.parts));
  assert.equal(windows, 1);
  assert.equal(result.exitCode, 2);
  assert.equal(db.prepare("SELECT cycles FROM yahoo_schedules").get().cycles, 1);
});

test("quote runs share a frozen fields view without planning financial probes", async () => {
  const { queryYahooSeries } = await import("../src/storage/yahoo-registry.js");
  const result = await execute(quotes, { transport });
  assert.equal(result.exitCode, 0);
  const [a, b] = result.reports!;
  const n = db.prepare("SELECT count(*) n FROM yahoo_field_registry").get().n;
  assert.ok(n > 0);
  assert.equal(a.series?.fields, n);
  assert.equal(b.series?.fields, n);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_series_plan").get().n, 0);
  const first = (runId: string) => queryYahooSeries({ runId, view: "fields", limit: 2 });
  const page = await first(b.runId);
  assert.equal(page.runId, b.runId);
  assert.ok(page.nextCursor);
  assert.equal(db.prepare("SELECT field_source FROM yahoo_runs WHERE id=?").get(b.runId).field_source, a.runId);
  assert.deepEqual(page.rows, (await first(a.runId)).rows);
  const next = () => queryYahooSeries({ view: "fields", cursor: page.nextCursor!, limit: 2 });
  const saved = await next();
  db.prepare("INSERT INTO yahoo_template_versions VALUES(?, 'source','digest','x','[]','[\"newSeries\"]','parsed')").run(a.runId);
  const other = await execute({ ...quotes, symbols: ["IBM"], strategy: "incremental" }, { transport });
  assert.equal(other.report?.series?.fields, n + 1);
  assert.deepEqual(await next(), saved);
  assert.equal((await queryYahooSeries({ runId: b.runId, view: "fields", key: "newSeries" })).rows.length, 0);
});
