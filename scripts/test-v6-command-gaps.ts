import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { execute } from "../src/services/yahoo-command.js";
import { planYahooFull } from "../src/services/yahoo-full.service.js";
import { choose, type Job } from "../src/services/yahoo-scheduler.js";

function sandbox(t: import("node:test").TestContext, investing = false) {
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
    let rejectCookie=process.env.REJECT_COOKIE==="1";
    createRequire(process.cwd()+"/package.json")("undici").fetch=async raw=>{
      appendFileSync(process.env.LOGFILE,raw+"\\n");
      const url=new URL(raw);
      if(url.hostname==="fc.yahoo.com" && rejectCookie){
        rejectCookie=false;
        return new Response("missing cookie");
      }
      if(url.hostname==="fc.yahoo.com")return new Response("",{headers:{"set-cookie":"test=1"}});
      if(url.pathname.endsWith("getcrumb"))return new Response("test");
      if(url.pathname.endsWith("/quote"))return Response.json({quoteResponse:{result:[{symbol:url.searchParams.get("symbols"),regularMarketPrice:42,currency:"USD"}]}});
      if(url.pathname.endsWith("/search"))return Response.json({news:[{uuid:"apple",title:"Apple news"}]});
      return new Response("restricted",{status:403});
    };
  `;
  const log = join(root, "calls");
  const manifest = join(root, "manifest.json");
  const wrapper = `
    import {appendFileSync} from "node:fs";
    import {runWithInvestingRequestHandler} from "./src/providers/investing.ts";
    await runWithInvestingRequestHandler(async (_method,_url,_headers,body)=>{
      const ticker=JSON.parse(body).query.match(/id: "([^"]+)"/)?.[1];
      appendFileSync(process.env.LOGFILE,"investing:"+ticker+"\\n");
      return {status:200,text:JSON.stringify({data:{investingAsset:{ticker: ticker ?? (body.includes("id: 2,") ? "MSFT" : "AAPL"),exchange:"NMS",marketData:{latestPrice:{value:42}}, investingID:ticker==="MSFT"?2:1}}})};
    },()=>import("./src/cli.ts"));
  `;
  function run(args: string[], value?: object, rejectCookie = false) {
    if (value) writeFileSync(manifest, JSON.stringify(value));
    return spawnSync(
      process.execPath,
      ["--import", "tsx", ...(investing ? ["--input-type=module", "-e", wrapper] : []),
        "src/cli.ts", ...args, ...(value ? ["--manifest", manifest] : [])],
      {
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          YAHOO_STOCK_MCP_SQLITE_PATH: path,
          ...(args.includes("--dry-run") ? { YAHOO_STOCK_MCP_PYTHON: "/missing" } : {}),
          REJECT_COOKIE: rejectCookie ? "1" : "0",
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
for (const symbols of [["AAPL"], ["AAPL", "MSFT"]]) {
  test(`CLI resumes rejected acquisition and only projects missing quotes for ${symbols}`, (t) => {
    const { db, run } = sandbox(t, true);
    db.exec("INSERT INTO instruments(symbol) VALUES ('AAPL'), ('MSFT')");
    const first = run(["sync"], { symbols, datasets: ["quote"], includeDiscovery: false }, true);
    assert.equal(first.status, 1, first.stderr);
    const result = JSON.parse(first.stdout);
    const reports = result.reports ?? [result.report];
    assert.equal(reports.filter((r: any) => r.tasks.failed).length, 1);
    const quoted = () => db.prepare("SELECT COUNT(*) n FROM sync_state WHERE last_quote_at IS NOT NULL").get()?.n;
    assert.equal(quoted(), symbols.length - 1);
    if (symbols.length === 1) {
      // A pre-fix run may already have cached a projection against zero captures.
      db.prepare("UPDATE yahoo_compat_sync SET status='failed',projection_json=? WHERE run_id=?").run(
        JSON.stringify({ id: "symbol:AAPL", status: "failed", required: true, reasons: ["missing Yahoo input object"] }),
        result.id,
      );
    } else {
      assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_compat_sync WHERE status='pending'").get()?.n, 1);
    }
    // Any second projection of an already successful sibling will overwrite this timestamp.
    db.exec("UPDATE sync_state SET last_quote_at='2000-01-01 00:00:00'");
    const resumed = run(["sync", "--resume", result.id]);
    const response = JSON.parse(resumed.stdout);
    assert.equal((response.reports ?? [response.report]).every((r: any) => r.status === "success"), true);
    assert.equal(quoted(), symbols.length, resumed.stderr);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM sync_state
      WHERE last_incremental_at IS NOT NULL AND full_synced=0 AND error_count=0`).get()?.n, symbols.length);
    assert.equal(response.compatibility.results.length, symbols.length);
    assert.ok(response.compatibility.results.every((r: any) => r.projection.status === "complete"));
    assert.equal(db.prepare("SELECT COUNT(*) n FROM sync_state WHERE last_quote_at LIKE '2000-%'").get()?.n, symbols.length - 1);
    db.exec("UPDATE sync_state SET last_quote_at='2000-01-01 00:00:00'");
    const again = run(["sync", "--resume", result.id]);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM sync_state WHERE last_quote_at LIKE '2000-%'").get()?.n, symbols.length);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_captures").get()?.n, symbols.length);
  });
}
test("CLI retries only the failed local quote write on the same archive without provider calls", (t) => {
  const { db, run, log } = sandbox(t, true);
  db.exec(`INSERT INTO instruments(id,symbol) VALUES (1,'AAPL'), (2,'MSFT');
    CREATE TRIGGER reject_quote BEFORE INSERT ON sync_state
      WHEN NEW.instrument_id=1 AND NEW.last_quote_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT,'quote write rejected'); END`);
  const first = run(["sync"], { symbols: ["AAPL", "MSFT"], datasets: ["quote"], includeDiscovery: false });
  assert.equal(first.status, 1, first.stderr);
  const group = JSON.parse(first.stdout);
  const failed = group.compatibility.results.find((r: any) => r.symbol === "AAPL");
  assert.equal(failed.projection.status, "failed");
  assert.match(failed.projection.reasons.join(" "), /quote write rejected/);
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /investing:MSFT/);
  const quote = (id: number) => db.prepare("SELECT last_quote_at FROM sync_state WHERE instrument_id=?").get(id)?.last_quote_at;
  assert.ok(!quote(1));
  assert.ok(quote(2));
  db.exec("UPDATE sync_state SET last_quote_at='2000-01-01 00:00:00' WHERE instrument_id=2");
  const resume = () => run(["sync", "--resume", group.id]);
  assert.equal(resume().status, 1);
  db.exec("DROP TRIGGER reject_quote");
  const recovered = resume();
  assert.equal(recovered.status, 0, recovered.stderr);
  const { compatibility } = JSON.parse(recovered.stdout);
  assert.equal(compatibility.status, "success");
  assert.ok(compatibility.results.every((r: any) => r.projection.status === "complete"));
  assert.ok(quote(1));
  assert.equal(quote(2), "2000-01-01 00:00:00");
  db.exec("UPDATE sync_state SET last_quote_at='2000-01-01 00:00:00' WHERE instrument_id=1");
  assert.deepEqual(JSON.parse(resume().stdout).compatibility, compatibility);
  assert.equal(quote(1), "2000-01-01 00:00:00");
  assert.equal(readFileSync(log, "utf8"), calls);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_captures").get()?.n, 2);
});
test("CLI keeps a successful quote when retrying a failed news write for the same symbol", (t) => {
  const { db, run, log } = sandbox(t, true);
  db.exec(`INSERT INTO instruments(symbol) VALUES ('AAPL');
    CREATE TRIGGER reject_news BEFORE INSERT ON news_articles
      BEGIN SELECT RAISE(ABORT,'news write rejected'); END`);
  const first = run(["sync"], { symbols: ["AAPL"], datasets: ["quote", "search"], includeDiscovery: false });
  assert.equal(first.status, 1, first.stderr);
  const result = JSON.parse(first.stdout);
  assert.match(result.compatibility.results[0].projection.reasons.join(" "), /news write rejected/);
  const calls = readFileSync(log, "utf8");
  const quote = () => db.prepare("SELECT last_quote_at FROM sync_state").get()?.last_quote_at;
  assert.ok(quote());
  db.exec("DROP TRIGGER reject_news; UPDATE sync_state SET last_quote_at='2000-01-01 00:00:00'");
  const resumed = run(["sync", "--resume", result.id]);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(db.prepare("SELECT title FROM news_articles WHERE id='apple'").get()?.title, "Apple news");
  assert.equal(quote(), "2000-01-01 00:00:00");
  assert.equal(readFileSync(log, "utf8"), calls);
});
test("two registered CLI symbols each project exactly once and group resume is idempotent", (t) => {
  const { db, run } = sandbox(t);
  db.exec("INSERT INTO instruments(symbol,yahoo_symbol) VALUES ('LOCAL','AAPL'), ('MSFT','MSFT')");
  const result = run(["sync"], { symbols: ["LOCAL", "MSFT"], datasets: ["quote"], includeDiscovery: false });
  const group = JSON.parse(result.stdout);
  assert.equal(group.reports.length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_compat_sync").get()?.n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sync_state WHERE last_quote_at IS NOT NULL").get()?.n, 2);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM sync_state
    WHERE last_incremental_at IS NOT NULL AND error_count>0 AND last_error LIKE 'investingSnapshot:%'`).get()?.n, 2);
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

for (const [stage, target] of [
  ["outcome", "INSERT ON sync_state WHEN NEW.last_incremental_at IS NOT NULL"],
  ["receipt", "UPDATE OF status ON yahoo_compat_sync WHEN NEW.status='success'"],
]) {
  test("CLI recovers a rejected " + stage + " without repeating successful provider requests", t => {
    const { db, run, log } = sandbox(t, true);
    db.exec(`INSERT INTO instruments(symbol) VALUES ('AAPL');
      CREATE TRIGGER reject_commit BEFORE ${target} BEGIN SELECT RAISE(ABORT,'write rejected'); END`);
    const first = run(["sync"], { symbols: ["AAPL"], datasets: ["quote"], includeDiscovery: false });
    assert.equal(first.status, 1);
    const calls = readFileSync(log, "utf8");
    assert.match(calls, /investing:AAPL/);
    const state = () => db.prepare("SELECT last_incremental_at FROM sync_state").get()?.last_incremental_at;
    const receipt = () => db.prepare("SELECT run_id,status FROM yahoo_compat_sync").get()!;
    assert.equal(state(), null);
    assert.equal(receipt().status, "running");
    db.exec("DROP TRIGGER reject_commit");
    for (let i = 0; i < 2; i++) {
      const resumed = run(["sync", "--resume", String(receipt().run_id)]);
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.equal(receipt().status, "success");
      assert.ok(state());
      assert.equal(readFileSync(log, "utf8"), calls);
    }
  });
}
