import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execute } from "../src/services/yahoo-command.js";
import { prepareRun } from "../src/services/yahoo-full.service.js";
import { createYahooRun } from "../src/storage/yahoo-full.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";
import type { YahooTask } from "../src/providers/yahoo-contracts.js";
let tmp: string;
let db: any;
let calls: string[];
const previous = { ...process.env };
beforeEach(async () => {
  tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-exec-"));
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = resolve(tmp, "test.db");
  delete process.env.YAHOO_STOCK_MCP_OBJECT_ROOT;
  const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
  applySqliteMigrations(conn);
  conn.close();
  db = await sqliteDatabase();
  calls = [];
});
afterEach(() => {
  closeStorageBackend();
  for (const k of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_OBJECT_ROOT"]) {
    if (previous[k] == null) delete process.env[k];
    else process.env[k] = previous[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

const quotes = { symbols: ["AAPL", "MSFT"], datasets: ["quote"], includeDiscovery: false };
const transport = {
  async capture(t: YahooTask) {
    calls.push(t.scopeKey);
    const bodyText = JSON.stringify({
      quoteResponse: { result: [{ symbol: t.scopeKey.slice(7), regularMarketPrice: 42 }] },
    });
    return {
      ...t,
      ...t.request,
      body: t.request.body ? JSON.stringify(t.request.body) : null,
      id: randomUUID(),
      status: 200,
      fetchedAt: new Date().toISOString(),
      bodyText,
      byteLength: Buffer.byteLength(bodyText),
      contentType: "application/json",
      digest: createHash("sha256").update(bodyText).digest("hex"),
      leaves: [],
      redactedPaths: [],
      error: null,
    };
  },
} as any;
afterEach(() => {
  if (previous.YAHOO_STOCK_MCP_PYTHON) process.env.YAHOO_STOCK_MCP_PYTHON = previous.YAHOO_STOCK_MCP_PYTHON;
  else delete process.env.YAHOO_STOCK_MCP_PYTHON;
});
test("default download restriction is a visible diagnostic and explicit download remains required", async () => {
  for (const explicit of [false, true]) {
    const plan = prepareRun(
      db,
      { symbols: ["AAPL"], includeDiscovery: false, ...(explicit ? { datasets: ["quote", "extensions"] } : {}) },
      Date.now(),
    );
    plan.tasks = plan.tasks.filter((t: YahooTask) => t.dataset === "quote" || t.variant === "download");
    const { id } = await createYahooRun(plan);
    const result = await execute(
      { resume: id },
      {
        transport: {
          ...transport,
          async capture(t: YahooTask) {
            const c = await transport.capture(t);
            return t.variant === "download" ? { ...c, status: 401 } : c;
          },
        },
      },
    );
    assert.equal(result.report?.tasks.restricted, 1);
    assert.equal(result.exitCode, explicit ? 2 : 0);
  }
});
const analytics = { ...quotes, outputs: ["analytics"] as ["analytics"] };
test("preflight obeys slice and resume repeats dependency check before HTTP", async () => {
  const slow = resolve(tmp, "slow");
  writeFileSync(slow, "#!/bin/sh\nexec sleep 0.7\n", { mode: 0o755 });
  process.env.YAHOO_STOCK_MCP_PYTHON = slow;
  const start = Date.now();
  const result = await execute(analytics, { timeBudgetMs: 50, transport });
  assert.ok(Date.now() - start < 500);
  assert.equal(result.status, "paused");
  assert.ok(result.id);
  assert.equal(calls.length, 0);
  process.env.YAHOO_STOCK_MCP_PYTHON = "/missing";
  const retry = await execute({ resume: result.id }, { transport });
  assert.equal(retry.exitCode, 1);
  assert.equal(calls.length, 0);
});
test("build slice is resumable by group without re-fetching or spawning a second build", async () => {
  const slow = resolve(tmp, "slow");
  const log = resolve(tmp, "log");
  writeFileSync(
    slow,
    `#!/bin/sh
 if [ "$3" = build ]; then echo "$5" >>"${log}"; sleep 0.9; exit 1; fi
 echo '{"state":"complete"}'
 `,
    { mode: 0o755 },
  );
  process.env.YAHOO_STOCK_MCP_PYTHON = slow;
  const start = Date.now();
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (existsSync(log)) controller.abort();
  }, 10);
  const result = await execute(analytics, { timeBudgetMs: 5000, signal: controller.signal, transport }).finally(() =>
    clearInterval(timer),
  );
  assert.ok(Date.now() - start < 5000);
  assert.equal(result.status, "paused");
  const job = result.parts.at(-1)!;
  assert.match(job.id, /^gen-/);
  const next = await execute({ resume: result.id }, { timeBudgetMs: 50, transport });
  assert.equal(next.parts.at(-1)?.id, job.id);
  assert.equal(calls.length, 2);
  const final = await execute({ resume: result.id }, { transport });
  assert.equal(final.exitCode, 1);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1);
  assert.equal(final.parts.at(-1)?.id, job.id);
});
test("stock refresh persists one mapped Yahoo run and only requested chart intervals", async () => {
  db.exec("INSERT INTO instruments(symbol,yahoo_symbol) VALUES('LOCAL','AAPL')");
  const { refreshStock } = await import("../src/services/yahoo-stock-refresh.js");
  const first = await refreshStock("LOCAL", "incremental", "15m", { transport, signal: AbortSignal.abort() });
  assert.equal(first.status, "paused");
  assert.equal(calls.length, 0);
  assert.equal(first.resumeId, first.id);
  const row = db.prepare("SELECT * FROM yahoo_stock_refresh WHERE run_id=?").get(first.id);
  assert.equal(row.symbol, "LOCAL");
  const list = db
    .prepare(
      "SELECT DISTINCT json_extract(query_json,'$.interval') val FROM yahoo_tasks WHERE run_id=? AND dataset='chart' ORDER BY val",
    )
    .all(first.id);
  assert.deepEqual(
    list.map((r: any) => r.val),
    ["15m", "1d"],
  );
  const run = db.prepare("SELECT manifest_json FROM yahoo_runs WHERE id=?").get(first.id);
  assert.deepEqual(JSON.parse(run.manifest_json).symbols, ["AAPL"]);
  assert.deepEqual(JSON.parse(run.manifest_json).outputs, ["standard"]);
});
test("market schedule honors early close, template changes and rolling windows independently", async () => {
  const { marketSessions, recordSessions, planRefresh } = await import("../src/services/yahoo-refresh-clock.js");
  const open = Date.parse("2026-12-24T09:30:00-05:00"),
    close = Date.parse("2026-12-24T13:00:00-05:00");
  const input = { symbols: ["AAPL"], regions: ["US"], includeDiscovery: false };
  recordSessions(
    db,
    marketSessions("US", {
      finance: {
        marketTimes: [
          {
            marketTime: [
              { id: "US", open: "2026-12-24T09:30:00-05:00", close: "2026-12-24T13:00:00-05:00" },
              { id: "JP", open: "2026-12-25T09:30:00+09:00", close: "2026-12-25T13:00:00+09:00" },
            ],
          },
        ],
      },
    }),
    open,
  );
  const start = planRefresh(db, input, open);
  const during = planRefresh(db, input, open + 300000, start.state);
  assert.deepEqual(during.layers, [3]);
  const closing = planRefresh(db, input, close, during.state);
  assert.ok(closing.layers.includes(1));
  assert.ok(!planRefresh(db, input, close + 1000, closing.state).layers.length);
  db.prepare(
    "INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at) VALUES('tpl','{}','v','success','x','x')",
  ).run();
  db.prepare("INSERT INTO yahoo_template_versions VALUES('tpl','url','changed','x','[]','[]','parsed')").run();
  const news = planRefresh(db, input, close + 2000, closing.state);
  assert.deepEqual(news.layers, [2]);
  db.exec(
    "INSERT INTO instruments(id,symbol) VALUES(1,'AAPL');INSERT INTO company_events(instrument_id,event_type,event_date) VALUES(1,'EARNINGS','2026-12-24')",
  );
  const disclosed = planRefresh(db, input, close + 3000, news.state);
  assert.deepEqual(disclosed.layers, [2]);
  const holiday = planRefresh(db, input, close + 86400000, disclosed.state);
  assert.ok(!holiday.layers.includes(1));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_market_sessions").get().n, 1);
});
test("scheduled close reuses frozen membership, projects one quote and avoids a holiday refresh", async () => {
  const { schedule } = await import("../src/services/yahoo-command.js");
  const open = "2026-12-24T09:30:00-05:00",
    close = "2026-12-24T13:00:00-05:00";
  let now = Date.parse(open);

  const opts = {
    transport: {
      ...transport,
      async capture(task: YahooTask) {
        const result = await transport.capture(task);
        if (task.variant === "time") {
          const bodyText = JSON.stringify({ finance: { marketTimes: [{ marketTime: [{ id: "us", open, close }] }] } });
          return {
            ...result,
            bodyText,
            byteLength: bodyText.length,
            digest: createHash("sha256").update(bodyText).digest("hex"),
          };
        }
        if (task.dataset !== "screener") return result;
        const bodyText = JSON.stringify({
          finance: {
            result: [
              {
                rawCriteria: task.request.body,
                total: 1,
                start: 0,
                quotes: [{ symbol: "AAPL", quoteType: "EQUITY", exchange: "NMS", region: "US" }],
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
    },
    maxRequests: 10,
    now: () => now,
  };
  const manifest = {
    universe: ["US"],
    datasets: ["quote"],
    outputs: ["standard"] as ["standard"],
    includeDiscovery: false,
  };
  const start = await schedule(manifest, opts);
  assert.equal(start.exitCode, 0, JSON.stringify(start.parts));
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_market_sessions").get().n, 1);
  calls = [];
  now = Date.parse(close) - 1000;
  await schedule(manifest, opts);
  assert.deepEqual(calls, []);
  now += 1000;
  const renewed = await schedule(manifest, opts);
  assert.deepEqual(calls, ["symbol:AAPL"]);
  assert.equal(renewed.exitCode, 0, JSON.stringify(renewed.parts));
  assert.equal(
    db.prepare("SELECT last_calendar_version FROM yahoo_scheduler_state").get().last_calendar_version,
    db.prepare("SELECT version FROM yahoo_market_sessions").get().version,
  );
  calls = [];
  now += 86400000;
  assert.equal((await schedule(manifest, opts)).exitCode, 0);
  assert.deepEqual(calls, ["universe:US", "universe:US"]);
});
test("failed authentication with analytics retries acquisition on the original id", async () => {
  const runtime = resolve(tmp, "runtime");
  writeFileSync(
    runtime,
    `#!/bin/sh
 if [ "$3" = build ];then exit 1;fi
 echo '{"state":"complete"}'
 `,
    { mode: 0o755 },
  );
  process.env.YAHOO_STOCK_MCP_PYTHON = runtime;
  const initial = await execute(
    { ...analytics, symbols: ["AAPL"] },
    {
      transport: {
        ...transport,
        async capture() {
          throw Error("authentication unavailable");
        },
      },
    },
  );
  assert.equal(initial.exitCode, 1);
  assert.equal(
    db.prepare("SELECT terminal FROM yahoo_tasks WHERE run_id=?").get(initial.id).terminal,
    "transport-rejected",
  );
  const resumed = await execute({ resume: initial.id }, { transport });
  assert.equal(resumed.id, initial.id);
  assert.deepEqual(calls, ["symbol:AAPL"]);
  assert.equal(resumed.report?.status, "success");
});
test("learning a past close during initial refresh does not immediately repeat quotes", async () => {
  const {schedule}=await import("../src/services/yahoo-command.js");
  const options={maxRequests:6,now:()=>Date.parse("2026-12-25T02:00:00Z"), transport:{
    ...transport, async capture(task:YahooTask){
      const result=await transport.capture(task);
      if(task.variant!=="time")return result;
      const bodyText=JSON.stringify({finance:{marketTimes:[{marketTime:[{id:"us",open:"2026-12-24T14:30:00Z",close:"2026-12-24T18:00:00Z"}]}]}});
      return {...result,bodyText,byteLength:bodyText.length,digest:createHash("sha256").update(bodyText).digest("hex")};
    }
  }};
  const manifest={symbols:["AAPL"],regions:["US"],datasets:["quote"],includeDiscovery:false};
  assert.equal((await schedule(manifest,options)).exitCode,0);
  calls=[];
  const next=await schedule(manifest,options);
  assert.deepEqual(calls,[]);
  assert.equal(next.retryAt,"2026-12-26T02:00:00.000Z");
});
