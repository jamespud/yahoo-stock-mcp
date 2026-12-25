import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Response } from "undici";
import { CATALOG_VERSION } from "../src/providers/yahoo-catalog.js";
import { makeTask } from "../src/providers/yahoo-contracts.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { execute } from "../src/services/yahoo-command.js";
import { resumeYahooFull } from "../src/services/yahoo-full.service.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";
import { reserve } from "../src/storage/yahoo-budget.js";
import { createYahooRun, getYahooHostRetryAt, setYahooHostRetryAt } from "../src/storage/yahoo-full.js";
import { claim, release } from "../src/storage/yahoo-work.js";

const start = Date.parse("2026-12-23T23:59:00Z");
const host = "query1.finance.yahoo.com";
const quote = makeTask({
  scopeKey: "symbol:AAPL", dataset: "quote", variant: "quote",
  request: { host, method: "GET", path: "/v7/finance/quote", query: { symbols: "AAPL" } },
});
const manifest = { symbols: ["AAPL"], datasets: ["quote"], includeDiscovery: false, maxRequests: 6 };
const plan = { manifest, tasks: [quote], catalogVersion: CATALOG_VERSION, workSnapshot: "shared" };
let tmp: string;
let db: any;
const env = { ...process.env };
beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "yahoo-attempt-"));
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = join(tmp, "ledger.db");
  process.env.YAHOO_STOCK_MCP_OBJECT_ROOT = join(tmp, "objects");
  const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
  applySqliteMigrations(conn);
  conn.close();
  db = await sqliteDatabase();
});
afterEach(() => {
  closeStorageBackend();
  for (const key of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_OBJECT_ROOT"]) {
    if (env[key] == null) delete process.env[key];
    else process.env[key] = env[key];
  }
  rmSync(tmp, { recursive: true, force: true });
});

function ledger() {
  return db.prepare("SELECT host,received_bytes,stored_bytes FROM yahoo_budget_attempts ORDER BY rowid").all()
    .map((row: any) => [row.host, row.received_bytes, row.stored_bytes]);
}

test("reserve fences the current owner, run, expiry, release and latest generation under clock rollback", async () => {
  const { id } = await createYahooRun(plan);
  const lease = claim(db, id, quote, start)!;
  assert.throws(() => reserve(db, { ...lease, owner: "other" }, host, start), /STALE_LEASE/);
  assert.throws(() => reserve(db, { ...lease, runId: "other" }, host, start), /STALE_LEASE/);
  assert.throws(() => reserve(db, lease, host, lease.expiresAt), /STALE_LEASE/);
  const next = claim(db, id, quote, lease.expiresAt)!;
  assert.throws(() => reserve(db, lease, host, start + 1), /STALE_LEASE/);
  release(db, next, next.expiresAt - 2);
  assert.throws(() => reserve(db, next, host, next.expiresAt - 1), /STALE_LEASE/);
  assert.deepEqual(ledger(), []);
});

test("takeover after auth and a 503 fences the next send across UTC midnight without refunding prior sends", async () => {
  const first = await createYahooRun(plan);
  const second = await createYahooRun(plan);
  const other = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH!);
  let clock = start;
  let calls = 0;
  const now = () => clock;
  const transport = new YahooCaptureTransport({
    now, sleep: async () => {},
    fetcher: async () => {
      clock += 21_000;
      if (++calls === 1) return new Response("cookie", { headers: { "set-cookie": "A=1" } });
      if (calls === 2) return new Response("crumb");
      if (calls === 3) {
        // Authentication renewed the live claim. Simulate a stalled worker
        // through the actual expiry before the second connection takes over.
        assert.equal(claim(other.db, second.id, quote, now()), null);
        clock = other.db.prepare("SELECT expires_at FROM yahoo_work_claims WHERE generation=1").get().expires_at;
        assert.equal(claim(other.db, second.id, quote, now())?.generation, 2);
      }
      return new Response(null, { status: 503 });
    },
  });
  try {
    await assert.rejects(resumeYahooFull(first.id, { now, transport }), /STALE_LEASE/);
    assert.equal(calls, 3);
    assert.equal(db.prepare("SELECT requests_used FROM yahoo_runs WHERE id=?").get(first.id).requests_used, 3);
    assert.equal(db.prepare("SELECT attempts FROM yahoo_tasks WHERE run_id=?").get(first.id).attempts, 3);
    assert.equal(db.prepare("SELECT count(*) n FROM yahoo_budget_attempts WHERE attempt_day='2026-12-24'").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM yahoo_captures").get().n, 0);
    assert.equal(db.prepare("SELECT released_at FROM yahoo_work_claims WHERE generation=2").get().released_at, null);
  } finally {
    other.close();
  }
});

test("Retry-After zero pauses the cookie host and leaves unrelated hosts runnable", async () => {
  const now = () => start;
  const transport = new YahooCaptureTransport({
    now, fetcher: async () => new Response(null, { status: 429, headers: { "retry-after": "0" } }),
  });
  const result = await execute(manifest, { now, transport });
  assert.equal(result.status, "paused");
  assert.deepEqual(ledger(), [["fc.yahoo.com", 0, 0]]);
  assert.ok(Date.parse(result.report!.retryAt!) > start);
  assert.equal(await getYahooHostRetryAt(host), 0);
  await execute({ resume: result.id }, { now, transport });
  assert.equal(transport.requestsUsed, 1);
});

test("an elapsed cooldown cannot spin through the budget within a single dispatch", async () => {
  let clock = start;
  const now = () => (clock += 2000);
  const transport = new YahooCaptureTransport({
    now, fetcher: async () => new Response(null, { status: 429, headers: { "retry-after": "1" } }),
  });
  const result = await execute(manifest, { now, transport });
  assert.equal(result.status, "paused");
  assert.equal(transport.requestsUsed, 1);
});

test("a later shorter 429 cannot shorten the crumb cooldown or charge a blocked request", async () => {
  const { id } = await createYahooRun(plan);
  const lease = claim(db, id, quote, start)!;
  const crumb = "query2.finance.yahoo.com";
  await setYahooHostRetryAt(crumb, start + 90_000);
  await setYahooHostRetryAt(crumb, start + 1000);
  assert.equal(await getYahooHostRetryAt(crumb), start + 90_000);
  assert.throws(() => reserve(db, lease, crumb, start + 2000), { host: crumb, retryAfterMs: 88_000 });
  assert.deepEqual(ledger(), []);
});

test("each authentication body and the redacted archive have separate byte counts", async () => {
  const body = '{"crumb":"x", "symbol":"AAPL"}';
  const transport = new YahooCaptureTransport({
    fetcher: async url => {
      if (url.includes("fc.yahoo.com")) return new Response("cookie", { headers: { "set-cookie": "A=1" } });
      if (url.includes("getcrumb")) return new Response("crumb");
      return new Response(body);
    },
  });
  await execute(manifest, { transport });
  assert.deepEqual(ledger(), [
    ["fc.yahoo.com", 6, 0], ["query2.finance.yahoo.com", 5, 0],
    [host, Buffer.byteLength(body), Buffer.byteLength('{"crumb":"[REDACTED]","symbol":"AAPL"}')],
  ]);
});

test("aborting after four chunks keeps the received bytes and publishes nothing", async () => {
  const controller = new AbortController();
  let chunks = 0;
  const transport = new YahooCaptureTransport({
    fetcher: async () => new Response(new ReadableStream({
      pull(stream) {
        if (++chunks <= 4) stream.enqueue(new Uint8Array(8192));
        else setImmediate(() => controller.abort());
      },
    })),
  });
  const result = await execute({ ...manifest, datasets: ["chart"], maxBytes: 1, maxRequests: 1 },
    { transport, signal: controller.signal });
  assert.equal(result.status, "paused");
  assert.deepEqual(ledger(), [[host, 32768, 0]]);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_objects").get().n, 0);
});

test("a digest-only discovery page fits even when the byte budget is smaller than the response", async () => {
  const transport = new YahooCaptureTransport({
    fetcher: async () => new Response("<html>" + "x".repeat(1000) + "</html>"),
  });
  await execute({ ...manifest, datasets: ["discovery"], includeDiscovery: true, maxBytes: 1, maxRequests: 1 }, { transport });
  assert.deepEqual(ledger(), [["finance.yahoo.com", 1013, 0]]);
  assert.equal(db.prepare("SELECT bytes FROM yahoo_objects WHERE kind='evidence'").get()?.bytes, 0);
  assert.equal(db.prepare("SELECT bytes_used FROM yahoo_runs").get().bytes_used, 0);
});

test("cancellation while waiting for the shared HTTP limiter does not consume a request", async () => {
  const { id } = await createYahooRun(plan);
  const lease = claim(db, id, quote, start)!;
  const controller = new AbortController();
  const transport = new YahooCaptureTransport();
  transport.signal = controller.signal;
  transport.beforeRequest = name => { reserve(db, lease, name, start, 0, quote.taskKey); };
  const pending = transport.capture(quote);
  controller.abort();
  await assert.rejects(pending, error => error === controller.signal.reason);
  assert.deepEqual(ledger(), []);
  assert.equal(transport.requestsUsed, 0);
});

test("custom transport's first explicit send checks the authentication host before charging", async () => {
  await setYahooHostRetryAt("fc.yahoo.com", start + 60_000);
  let sends = 0;
  const transport = {
    beforeRequest: undefined as ((host: string) => void) | undefined,
    async capture(): Promise<never> {
      this.beforeRequest!("fc.yahoo.com");
      sends++;
      throw new Error("unexpected send");
    },
  };
  const result = await execute(manifest, { now: () => start, transport });
  assert.equal(sends, 0);
  assert.equal(result.status, "paused");
  assert.deepEqual(ledger(), []);
  assert.equal(db.prepare("SELECT requests_used FROM yahoo_runs").get().requests_used, 0);
  assert.equal(db.prepare("SELECT attempts FROM yahoo_tasks").get().attempts, 0);
});

test("a capture-only 429 remains pending and is charged once with a future retryAt", async () => {
  const transport = {
    async capture() {
      return {
        ...quote, ...quote.request, query: {}, body: null, id: "limited", fetchedAt: new Date(start).toISOString(),
        status: 429, contentType: "text/plain", byteLength: 4, bodyText: "slow", digest: "limited",
        leaves: [], redactedPaths: [], dynamic: false, error: null,
      };
    },
  };
  const result = await execute(manifest, { now: () => start, transport });
  assert.equal(result.status, "paused");
  assert.deepEqual(ledger(), [[host, 4, 0]]);
  assert.ok(Date.parse(result.report!.retryAt!) > start);
});

test("a retained custom send hook charges every actual host once, even on failure", async () => {
  const transport = {
    beforeRequest: undefined as ((host: string) => void) | undefined,
    async capture(): Promise<never> {
      const send = this.beforeRequest!;
      send("fc.yahoo.com");
      send("query2.finance.yahoo.com");
      throw Object.assign(new Error("Yahoo HTTP 429"), { host: "query2.finance.yahoo.com", retryAfterMs: 0 });
    },
  };
  await execute(manifest, { now: () => start, transport });
  assert.deepEqual(ledger(), [["fc.yahoo.com", 0, 0], ["query2.finance.yahoo.com", 0, 0]]);
  assert.equal(db.prepare("SELECT requests_used FROM yahoo_runs").get().requests_used, 2);
});

test("losing the work record cannot convert a claimed task into a temporary probe", async () => {
  const { id } = await createYahooRun(plan);
  const lease = claim(db, id, quote, start)!;
  db.prepare("DELETE FROM yahoo_works WHERE work_key=?").run(lease.key);
  assert.throws(() => reserve(db, lease, host, start), /STALE_LEASE/);
  assert.deepEqual(ledger(), []);
});

test("a second task blocked on the same cookie host does not starve unauthenticated work", async () => {
  const another = makeTask({ ...quote, variant: "other" });
  const search = makeTask({
    scopeKey: "query:US", dataset: "search", variant: "search",
    request: { host, method: "GET", path: "/v1/finance/search", query: { q: "AAPL" } },
  });
  const { id } = await createYahooRun({ ...plan, tasks: [quote, another, search] });
  const transport = new YahooCaptureTransport({
    fetcher: async url => url.includes("fc.yahoo.com")
      ? new Response(null, { status: 429, headers: { "retry-after": "0" } })
      : new Response("{}"),
  });
  const result = await resumeYahooFull(id, { now: () => start, transport });
  assert.deepEqual(ledger(), [["fc.yahoo.com", 0, 0], [host, 2, 2]]);
  assert.equal(result.tasks.pending, 2);
});

test("grouped probes charge raw bytes to the HTTP attempt that actually received them", async () => {
  const summary = JSON.stringify({ marketSummaryResponse: { result: [{ symbol: "^DJI", regularMarketPrice: 3 }] }, crumb: "x" });
  const hours = JSON.stringify({ finance: { marketTimes: [{ marketTime: [{
    id: "us", open: "2026-12-24T14:30:00Z", close: "2026-12-24T18:00:00Z",
  }] }] } });
  const transport = new YahooCaptureTransport({
    fetcher: async url => {
      if (url.includes("marketSummary")) return new Response(summary);
      if (url.includes("markettime")) return new Response(hours);
      if (url.includes("fc.yahoo.com")) return new Response("cookie", { headers: { "set-cookie": "A=1" } });
      return new Response("crumb");
    },
  });
  const result = await execute({ probeMarkets: ["US"], maxRequests: 4 }, { transport });
  assert.equal(result.status, "paused");
  assert.deepEqual(ledger(), [
    [host, Buffer.byteLength(summary), 0], [host, Buffer.byteLength(hours), 0],
    ["fc.yahoo.com", 6, 0], ["query2.finance.yahoo.com", 5, 0],
  ]);
  assert.equal(transport.onResponseBytes, undefined);
});

test("interrupted probes retain the chunks already received without storing a partial body", async () => {
  const controller = new AbortController();
  const transport = new YahooCaptureTransport({
    fetcher: async () => new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new Uint8Array(1024));
        setImmediate(() => controller.abort());
      },
    })),
  });
  const result = await execute({ probeMarkets: ["US"], maxRequests: 2 }, { transport, signal: controller.signal });
  assert.equal(result.status, "paused");
  assert.deepEqual(ledger(), [[host, 1024, 0]]);
});
