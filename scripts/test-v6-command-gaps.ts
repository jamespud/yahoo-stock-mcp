import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { execute } from "../src/services/yahoo-command.js";
import { planYahooFull } from "../src/services/yahoo-full.service.js";
import { choose, type Job } from "../src/services/yahoo-scheduler.js";

function sandbox(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "yahoo-command-"));
  const path = join(root, "test.db");
  const conn = openDatabase(path);
  applySqliteMigrations(conn);
  const db = conn.db;
  t.after(() => {
    conn.close();
    rmSync(root, { recursive: true, force: true });
  });
  const fixture = `
    import net from "node:net";
    import {appendFileSync} from "node:fs";
    import {createRequire} from "node:module";
    net.connect=()=>{throw new Error("offline Investing")};
    createRequire(process.cwd()+"/package.json")("undici").fetch=async raw=>{
      appendFileSync(process.env.LOGFILE,raw+"\\n");
      const url=new URL(raw);
      if(url.hostname==="fc.yahoo.com")return new Response("",{headers:{"set-cookie":"test=1"}});
      if(url.pathname.endsWith("getcrumb"))return new Response("test");
      if(url.pathname.endsWith("/quote"))return Response.json({quoteResponse:{result:[{symbol:url.searchParams.get("symbols"),regularMarketPrice:42,currency:"USD"}]}});
      return new Response("restricted",{status:403});
    };
  `;
  const log = join(root, "calls");
  const manifest = join(root, "manifest.json");
  function run(args: string[], value?: object) {
    if (value) writeFileSync(manifest, JSON.stringify(value));
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", ...args, ...(value ? ["--manifest", manifest] : [])],
      {
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          YAHOO_STOCK_MCP_SQLITE_PATH: path,
          YAHOO_STOCK_MCP_PYTHON: "/missing",
          YAHOO_STOCK_MCP_PROXY_URL: "",
          YAHOO_STOCK_MCP_REQUEST_DELAY_MS: "0",
          LOGFILE: log,
          NODE_OPTIONS: "--import=data:text/javascript;base64," + Buffer.from(fixture).toString("base64"),
        },
      },
    );
  }
  return { db, run, log };
}
test("two registered CLI symbols each project exactly once and group resume is idempotent", (t) => {
  const { db, run } = sandbox(t);
  db.exec("INSERT INTO instruments(symbol,yahoo_symbol) VALUES ('LOCAL','AAPL'), ('MSFT','MSFT')");
  const result = run(["sync"], { symbols: ["LOCAL", "MSFT"], datasets: ["quote"], includeDiscovery: false });
  const group = JSON.parse(result.stdout);
  assert.equal(group.reports.length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_compat_sync").get()?.n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sync_state WHERE last_quote_at IS NOT NULL").get()?.n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_compat_sync WHERE status='pending'").get()?.n, 0);
  assert.ok(group.compatibility.results.every((r: any) => r.projection?.status === "complete"));
  const resumed = run(["sync", "--resume", group.id]);
  assert.deepEqual(JSON.parse(resumed.stdout).compatibility.results, group.compatibility.results);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_captures").get()?.n, 2);
});
test("explicit archive selection never enqueues registered compatibility work", (t) => {
  const { db, run } = sandbox(t);
  db.exec("INSERT INTO instruments(symbol) VALUES ('AAPL')");
  const r = run(["sync"], { symbols: ["AAPL"], datasets: ["quote"], outputs: ["archive"], includeDiscovery: false });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_compat_sync").get()?.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sync_state").get()?.n, 0);
});
test("schedule dry run and unknown flags cannot dispatch", (t) => {
  const { db, run, log } = sandbox(t);
  const manifest = { regions: ["US"], datasets: ["market"], includeDiscovery: false };
  const result = run(["schedule", "--max-requests", "1", "--dry-run"], manifest);
  assert.equal(existsSync(log), false);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(run(["schedule", "--max-requests", "1", "--dry-rnu"], manifest).status, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_schedules").get()?.n, 0);
  assert.equal(existsSync(log), false);
});
test("missing analytics dependency propagates dry-run exit", (t) => {
  const { run, log } = sandbox(t);
  const result = run(["sync", "--dry-run"], { symbols: ["AAPL"], outputs: ["analytics"] });
  assert.equal(JSON.parse(result.stdout).exitCode, 1);
  assert.equal(result.status, 1);
  assert.equal(existsSync(log), false);
});
test("preview totals use the exact scope plans and leave fanout unknown", async () => {
  const p = await execute({ probeMarkets: ["US"], datasets: ["quote"], includeDiscovery: false }, { dryRun: true });
  assert.equal(p.knownRequests, 6);
  assert.equal(p.required, 6);
  const m = await execute({ regions: ["JP"], screens: ["day_gainers"], includeDiscovery: false }, { dryRun: true });
  assert.equal(
    m.knownRequests,
    (m.scopes as any[]).reduce((n, s) => n + s.requests, 0),
  );
  const u = await execute({ universe: ["US"], datasets: ["quote"], includeDiscovery: false }, { dryRun: true });
  assert.equal((u.estimation as any).dynamicUpperBound, null);
  assert.ok(planYahooFull({ symbols: ["AAPL"], includeDiscovery: false }).diagnostic >= 1);
  assert.equal(planYahooFull({ symbols: ["AAPL"], datasets: ["extensions"], includeDiscovery: false }).required, 1);
});
test("reserved slots select the actual oldest remaining background item", () => {
  const jobs: Job[] = ["a", "b", "c"].map((id, i) => ({
    id,
    layer: 2,
    priority: 1,
    background: true,
    market: "US",
    queuedAt: i,
    dueAt: 0,
  }));
  const first = choose(jobs, 10, 100);
  assert.equal(first?.id, "a");
  assert.equal(
    choose(
      jobs.filter((j) => j !== first),
      20,
      100,
    )?.id,
    "b",
  );
});

test("limited projection remains visible even when an independent provider succeeded", (t) => {
  const { db, run } = sandbox(t);
  db.exec("INSERT INTO instruments(symbol) VALUES ('AAPL')");
  const first = run(["sync"], { symbols: ["AAPL"], datasets: ["quote"], includeDiscovery: false });
  const id = JSON.parse(first.stdout).id;
  db.prepare("UPDATE yahoo_compat_sync SET status='partial',projection_json=? WHERE run_id=?").run(
    JSON.stringify({ status: "limited", reasons: ["unconfirmed financial observation"] }),
    id,
  );
  const resumed = run(["sync", "--resume", id]);
  assert.equal(resumed.status, 2);
  const response = JSON.parse(resumed.stdout);
  assert.equal(response.status, "limited");
  assert.equal(response.compatibility.results[0].projection.reasons[0], "unconfirmed financial observation");
});
