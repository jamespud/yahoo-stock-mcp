// CLI behaviour test: version / help / unknown-command handling (no DB required).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, initSqliteSchema, loadSqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend } from "../src/storage/sqlite.js";
import { getBars, getFinancials, getQuote } from "../src/services/query.service.js";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  incrementalBarsFrom,
  incrementalBarsStartFromCoverage,
  INCREMENTAL_BAR_REPLAY_DAYS,
  shouldSyncSectorMembers,
  summarizeBatchSyncStatus,
  summarizeSyncStatus,
} from "../src/services/sync.service.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsxBin = resolve(root, "node_modules/.bin/tsx" + (process.platform === "win32" ? ".cmd" : ""));
const cliEntry = resolve(root, "src/cli.ts");
const releaseTagScript = resolve(root, "scripts/verify-release-tag.mjs");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version: string };
const expectedVersion = `yahoo-stock-mcp ${pkg.version}`;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], extraEnv: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(tsxBin, [cliEntry, ...args], {
      cwd: root,
      env: { ...process.env, ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timeout running: yahoo-stock-mcp ${args.join(" ")}`));
    }, 10000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
    child.on("error", reject);
  });
}

async function testYahooSync() {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-cli-"));
  const path = resolve(tmp, "stocks.db");
  const manifest = resolve(tmp, "manifest.json");
  const log = resolve(tmp, "requests.log");
  const previousPath = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  const fixture = `
    import net from "node:net";
    import { appendFileSync } from "node:fs";
    const record = url => appendFileSync(process.env.REQUEST_LOG, url + "\\n");
    const connect = net.connect;
    net.connect = function (options, ...rest) {
      if (!options?.host) return connect.call(this, options, ...rest);
      record(options.host);
      throw new Error("offline Investing fixture");
    };
    const { createRequire } = await import("node:module");
    createRequire(process.cwd() + "/package.json")("undici").fetch = async raw => {
      record(raw);
      if (process.env.PAUSE_ON_REQUEST) return new Response("", { status: 429, headers: { "retry-after": "60" } });
      const url = new URL(raw);
      if (url.hostname === "fc.yahoo.com") return new Response("", { headers: { "set-cookie": "test=1" } });
      if (url.pathname.endsWith("getcrumb")) return new Response("test");
      if (url.pathname.includes("/chart/")) {
        return Response.json({ chart: { result: [{
          meta: { symbol: decodeURIComponent(url.pathname.split("/").pop()), dataGranularity: url.searchParams.get("interval") },
          timestamp: [Number(url.searchParams.get("period1"))],
          indicators: { quote: [{ close: [42], volume: [100] }] } }] } });
      }
      if (url.pathname.includes("timeseries/") && /(?:annualTotalRevenue|EQT07_3M|EQT07_12M)/.test(url.searchParams.get("type"))) {
        const symbol = decodeURIComponent(url.pathname.split("/").pop());
        const obs = [{ asOfDate: "2025-12-31", periodType: "12M", currencyCode: "USD", reportedValue: { raw: 123 } }];
        const result = url.searchParams.get("type").split(",").map(type => ({
          meta: { symbol: [symbol], type: [type] },
          [type]: type === "annualTotalRevenue" ? obs : /^EQT07_(3M|12M)$/.test(type) ?
            [{ ...obs[0], periodType: type.split("_")[1], restatedValue: { raw: 123 } }] : [],
        }));
        return Response.json({ timeseries: { result } });
      }
      return new Response("restricted", { status: 403 });
    };
  `;
  const env = {
    NODE_OPTIONS: "--import=data:text/javascript;base64," + Buffer.from(fixture).toString("base64"),
    PAUSE_ON_REQUEST: "", REQUEST_LOG: log, YAHOO_STOCK_MCP_SQLITE_PATH: path,
    YAHOO_STOCK_MCP_BARS_START_DATE: "2000-01-01", YAHOO_STOCK_MCP_REQUEST_DELAY_MS: "0", YAHOO_STOCK_MCP_PROXY_URL: "",
  };
  const sync = (...args: string[]) => runCli(["sync", ...args], env);
  const report = async (...args: string[]) => {
    const r = await sync(...args);
    assert.ok(r.stdout.startsWith("{"), r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = path;
  try {
    writeFileSync(manifest, JSON.stringify({ symbols: ["LOCAL"], includeDiscovery: false }));
    const plan = await report("--manifest", manifest, "--dry-run");
    assert.equal(plan.manifest.includeDiscovery, false, "implicit discovery must preserve manifest false");
    const exhaustive = await report("--symbol", "LOCAL", "--yahoo", "all", "--strategy", "exhaustive", "--no-discover", "--dry-run");
    assert.equal(exhaustive.manifest.strategy, "exhaustive");
    assert.equal(plan.manifest.strategy, "full", "new Yahoo all plans default to full");
    assert.ok(exhaustive.byDataset.series > plan.byDataset.series, "exhaustive plans include extra series batches");
    assert.equal((await report("--manifest", manifest, "--discover", "--dry-run")).manifest.includeDiscovery, true);
    writeFileSync(manifest, JSON.stringify({ symbols: ["LOCAL"], strategy: "exhaustive" }));
    assert.equal((await report("--manifest", manifest, "--dry-run")).manifest.strategy, "exhaustive");
    assert.equal((await report("--manifest", manifest, "--strategy", "incremental", "--dry-run")).manifest.strategy, "incremental");
    const light = await report("--symbol", "NEW", "--yahoo", "compact", "--dry-run");
    assert.equal(light.byDataset.statements, 1);
    assert.equal(light.byDataset.chart, 1);
    assert.deepEqual(light.manifest.outputs, ["standard"]);
    for (const args of [
      ["--sectors", "--dry-run"], ["--resume", "unknown", "--dry-run"],
      ["--symbol", "NEW", "--yahoo", "compact", "--max-requests", "1"],
      ["--symbol", "NEW", "--all"], ["--manifest", manifest, "--symbol", "NEW"],
      ["--resume", "unknown", "--no-discover"], ["--all", "--full", "--dry-run"],
      ["--symbol", "NEW", "--yahoo", "all", "--strategy", "fast", "--dry-run"],
      ["--symbol", "NEW", "--yahoo", "all", "--strategy"],
      ["--symbol", "NEW", "--yahoo", "compact", "--strategy", "full"],
      ["--symbol", "NEW", "--strategy", "incremental"],
      ["--symbol", "NEW", "--full", "--strategy", "incremental", "--dry-run"],
      ["--symbol", "NEW", "--yahoo", "all", "--strategy", "exhaustive", "--incremental", "--dry-run"],
      ["--sectors", "--strategy", "full"], ["--resume", "unknown", "--strategy", "full"],
    ]) {
      assert.equal((await sync(...args)).code, 1, args.join(" "));
      assert.ok(!existsSync(path) && !existsSync(log), "invalid combinations must have zero side effects: " + args);
    }

    // An empty file (e.g. mktemp) must not force schema setup for an offline plan.
    writeFileSync(path, "");
    const offline = await report("--symbol", "NEW", "--full", "--dry-run");
    assert.deepEqual(offline.manifest.symbols, ["NEW"]);
    assert.equal(readFileSync(path).length, 0);
    const conn = openDatabase(path);
    try {
      initSqliteSchema(conn);
      const db = conn.db;
      db.exec("INSERT INTO instruments(symbol, yahoo_symbol) VALUES ('LOCAL','REMOTE'), ('OTHER','OTHER')");
      const preview = await report("--all", "--full", "--dry-run");
      assert.deepEqual(preview.manifest.symbols, ["REMOTE", "OTHER"]);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_sync_modes").get()?.n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_runs").get()?.n, 0);
      assert.ok(!existsSync(log));
      const paused = await report("--symbol", "LOCAL", "--full", "--max-requests", "1");
      assert.equal(paused.status, "paused");
      assert.equal(paused.compatibility.reason, "budget");
      const before = readFileSync(log, "utf8");
      assert.equal(before.trim().split("\n").length, 1);
      assert.equal((await sync("--resume", paused.runId, "--dry-run", "--max-requests", "4")).code, 1);
      assert.equal(readFileSync(log, "utf8"), before);
      assert.equal(db.prepare("SELECT requests_used FROM yahoo_runs").get()?.requests_used, 1);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM sync_state").get()?.n, 0);
      const inherited = await report("--symbol", "LOCAL", "--incremental", "--dry-run");
      assert.deepEqual(inherited.manifest.symbols, ["REMOTE"]);
      assert.equal(inherited.manifest.strategy, "incremental");
      env.PAUSE_ON_REQUEST = "1";
      const throttled = await report("--symbol", "LOCAL", "--full", "--intraday", "5m", "--no-discover");
      env.PAUSE_ON_REQUEST = "";
      assert.equal(throttled.status, "paused");
      assert.equal(throttled.compatibility.reason, "paused");
      assert.equal(db.prepare("SELECT COUNT(*) n FROM sync_state").get()?.n, 0);
      db.prepare("UPDATE yahoo_runs SET retry_at_ms=0 WHERE id=?").run(throttled.runId);
      db.prepare("DELETE FROM yahoo_host_retry_at").run();
      // Simulate a process killed after claiming the compatible projection.
      assert.equal(db.prepare("UPDATE yahoo_compat_sync SET status='running' WHERE run_id=?").run(throttled.runId).changes, 1);
      const result = await report("--resume", throttled.runId);
      assert.ok(["limited", "partial", "failed"].includes(result.status));
      assert.equal(result.compatibility.results[0].symbol, "LOCAL");
      assert.match(readFileSync(log, "utf8"), /gql.api.investing.com/);
      assert.ok(db.prepare("SELECT 1 FROM sync_state WHERE instrument_id=1").get());
      assert.equal(Number((await getQuote("LOCAL"))?.latestBar.close), 42);
      assert.equal(Number((await getBars("LOCAL", "1d"))?.[0].close), 42);
      assert.equal(Number((await getFinancials("LOCAL"))?.periods[0].fields["Total Revenue"]), 123);
      const after = readFileSync(log, "utf8");
      assert.doesNotMatch(after, /chart\/REMOTE\?interval=1d&period1=946684800&/, "compatibility must not repeat Yahoo history fetch");
      const repeated = await report("--resume", result.runId);
      assert.deepEqual(repeated.compatibility.results, result.compatibility.results);
      assert.equal(readFileSync(log, "utf8"), after, "terminal resume must not repeat legacy sync");
      const mixed = await report("--all", "--incremental", "--no-discover");
      assert.deepEqual(mixed.compatibility.results.map((r: any) => r.symbol), ["LOCAL"]);
      assert.equal(mixed.reports.length, 2);
      assert.ok(mixed.parts.some((p: any) => p.id.startsWith("investing:")));
      const stored = mixed.reports.map((r: any) =>
        JSON.parse(db.prepare("SELECT manifest_json FROM yahoo_runs WHERE id=?").get(r.runId).manifest_json));
      assert.deepEqual(stored.map((m: any) => m.symbols[0]).sort(), ["OTHER", "REMOTE"]);
      assert.deepEqual(stored.find((m: any) => m.symbols[0] === "OTHER").outputs, ["standard"]);
      const beforeBudget = readFileSync(log, "utf8");
      const budget = await report("--symbol", "LOCAL", "--full", "--no-discover", "--max-requests", "5000");
      assert.notEqual(budget.status, "paused");
      assert.equal(budget.compatibility.reason, "budget");
      await report("--resume", budget.runId);
      assert.doesNotMatch(readFileSync(log, "utf8").slice(beforeBudget.length), /investing.com/);
      const unknown = await report("--symbol", "NEW", "--full", "--no-discover");
      assert.equal(unknown.compatibility.results.length, 0);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM instruments").get()?.n, 2);
      await sync("--symbol", "LOCAL", "--yahoo", "compact");
      const lightRun = await report("--symbol", "LOCAL");
      assert.ok(lightRun.parts.some((p: any) => p.id === "project:" + lightRun.id));
      assert.ok(db.prepare("SELECT 1 FROM yahoo_capture_refs WHERE run_id=?").get(lightRun.id));
      const beforeBatch = readFileSync(log, "utf8");
      const capped = await report("--all", "--yahoo", "compact", "--max-requests", "1");
      assert.equal(capped.resumeId, capped.id);
      assert.equal(capped.reports.length, 2);
      assert.equal(readFileSync(log, "utf8").slice(beforeBatch.length).trim().split("\n").length, 1);
      const resumed = await report("--resume", capped.id, "--max-requests", "30");
      assert.deepEqual(resumed.reports.map((r: any) => r.runId), capped.reports.map((r: any) => r.runId));
      assert.doesNotMatch(readFileSync(log, "utf8").slice(beforeBatch.length), /investing.com/);
    } finally {
      conn.close();
    }
  } finally {
    closeStorageBackend();
    if (previousPath === undefined) delete process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
    else process.env.YAHOO_STOCK_MCP_SQLITE_PATH = previousPath;
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testUpgradeGuidance() {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-upgrade-"));
  const path = resolve(tmp, "old stocks.db");
  const env = { YAHOO_STOCK_MCP_SQLITE_PATH: path };
  const migrations = loadSqliteMigrations();
  try {
    const old = openDatabase(path);
    try {
      applySqliteMigrations(old, migrations.slice(0, 1));
      old.db.exec("INSERT INTO instruments (symbol, name) VALUES ('AAPL', 'Apple')");
    } finally {
      old.close();
    }
    const before = readFileSync(path);
    for (const args of [["server"], ["sync", "--symbol", "AAPL", "--dry-run"], ["db:migrate"]]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", cliEntry, ...args], {
        cwd: root, env: { ...process.env, ...env }, input: "", encoding: "utf8", timeout: 10000,
      });
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /db:import-yahoo --source .* --target .* --dry-run/);
      assert.match(result.stderr, /YAHOO_STOCK_MCP_SQLITE_PATH/);
      assert.doesNotMatch(result.stderr, /no such (table|column)/);
    }
    const target = resolve(tmp, "v6");
    const args = ["db:import-yahoo", "--source", path, "--target", target];
    const preview = await runCli([...args, "--dry-run"], env);
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).sealed, false);
    assert.equal(existsSync(target), false);
    const imported = await runCli(args, env);
    assert.equal(imported.code, 0, imported.stderr);
    assert.equal(JSON.parse(imported.stdout).sealed, true);
    assert.deepEqual(readFileSync(path), before);
    const current = resolve(target, "old stocks.db");
    const ready = await runCli(["sync", "--all", "--dry-run", "--sqlite", current], env);
    assert.equal(ready.code, 0, ready.stderr);
    assert.match(ready.stdout, /AAPL/);

    const pending = resolve(tmp, "pending.db");
    const v6 = openDatabase(pending);
    try {
      applySqliteMigrations(v6, migrations.slice(0, -1));
    } finally {
      v6.close();
    }
    const result = await runCli(["sync", "--all", "--dry-run", "--sqlite", pending], env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /db:migrate/);
    assert.doesNotMatch(result.stderr, /db:import-yahoo/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  await testUpgradeGuidance();
  await testYahooSync();
  const validReleaseTag = spawnSync(process.execPath, [releaseTagScript, `v${pkg.version}`], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(validReleaseTag.status, 0, "release tag matching package version should pass");
  assert.match(validReleaseTag.stdout, /release tag verified/, "successful release-tag check should be explicit");

  const mismatchedReleaseTag = spawnSync(process.execPath, [releaseTagScript, "v999.0.0"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(mismatchedReleaseTag.status, 1, "mismatched release tag should fail");
  assert.ok(
    mismatchedReleaseTag.stderr.includes(`v${pkg.version}`),
    "mismatched release-tag error should name the expected package tag"
  );

  const missingPrefixReleaseTag = spawnSync(process.execPath, [releaseTagScript, pkg.version], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(missingPrefixReleaseTag.status, 1, "release tag without v prefix should fail");

  assert.equal(shouldSyncSectorMembers(), true, "sector members sync defaults to enabled");
  assert.equal(shouldSyncSectorMembers({ members: true }), true, "members=true stays enabled");
  assert.equal(shouldSyncSectorMembers({ members: false }), false, "members=false disables holdings sync");

  assert.equal(
    summarizeSyncStatus({
      bars: { status: "ok", count: 20 },
      yahooSummary: { status: "failed", error: "summary unavailable" },
      members: { status: "skipped" },
    }),
    "partial",
    "sector summary failure beside successful bars should be partial"
  );
  assert.equal(
    summarizeSyncStatus({
      bars: { status: "failed", error: "bars unavailable" },
      yahooSummary: { status: "failed", error: "summary unavailable" },
      members: { status: "skipped" },
    }),
    "failed",
    "sector should be failed when every attempted component fails"
  );
  assert.equal(
    summarizeSyncStatus({
      bars: { status: "ok", count: 20 },
      yahooSummary: { status: "ok" },
      members: { status: "failed", error: "members write failed" },
    }),
    "partial",
    "requested sector-member failure should make the sector partial"
  );

  assert.equal(summarizeBatchSyncStatus([]), "success", "empty batch should be successful");
  assert.equal(summarizeBatchSyncStatus(["success"]), "success", "single success should stay successful");
  assert.equal(
    summarizeBatchSyncStatus(["success", "success"]),
    "success",
    "all-success batch should stay successful"
  );
  assert.equal(
    summarizeBatchSyncStatus(["success", "partial"]),
    "partial",
    "any partial result should make a mixed batch partial"
  );
  assert.equal(
    summarizeBatchSyncStatus(["success", "failed"]),
    "partial",
    "a failed symbol beside a successful symbol should make the batch partial"
  );
  assert.equal(
    summarizeBatchSyncStatus(["partial", "failed"]),
    "partial",
    "mixed incomplete statuses should remain partial unless every symbol failed"
  );
  assert.equal(
    summarizeBatchSyncStatus(["failed", "failed"]),
    "failed",
    "an all-failed batch should be failed"
  );

  assert.equal(INCREMENTAL_BAR_REPLAY_DAYS, 3, "incremental replay window should stay explicit");
  assert.equal(
    incrementalBarsFrom("2026-08-03", Date.UTC(2030, 0, 1)),
    "2026-07-31",
    "incremental sync should replay recent days before the last stored bar"
  );
  assert.equal(
    incrementalBarsFrom(null, Date.UTC(2026, 8, 21, 12)),
    "2026-08-22",
    "first incremental sync should retain the 30-day bootstrap window"
  );
  assert.equal(
    incrementalBarsStartFromCoverage("2026-08-03", "2026-08-03", "2000-01-01", Date.UTC(2030, 0, 1)),
    "2026-07-31",
    "existing preferred-source coverage should use the replay window"
  );
  assert.equal(
    incrementalBarsStartFromCoverage(null, "2026-08-03", "2000-01-01", Date.UTC(2030, 0, 1)),
    "2000-01-01",
    "switching to a source with no rows should backfill full configured history"
  );
  assert.equal(
    incrementalBarsStartFromCoverage(null, null, "2000-01-01", Date.UTC(2026, 8, 21, 12)),
    "2026-08-22",
    "a brand-new instrument keeps the 30-day incremental bootstrap"
  );

  // version: subcommand and global flags must all print "<name> <version>".
  for (const flag of [["version"], ["--version"], ["-v"]]) {
    const r = await runCli(flag);
    assert.equal(r.code, 0, `${flag.join(" ")} exit code`);
    assert.equal(r.stdout.trim(), expectedVersion, `${flag.join(" ")} output`);
  }

  // general help.
  for (const flag of [["help"], ["--help"], ["-h"]]) {
    const r = await runCli(flag);
    assert.equal(r.code, 0, `${flag.join(" ")} exit code`);
    assert.match(r.stdout, /Usage:/, `${flag.join(" ")} shows usage`);
    assert.match(r.stdout, /Commands:/, `${flag.join(" ")} lists commands`);
    assert.match(r.stdout, /\bsync\b/, `${flag.join(" ")} mentions sync`);
    assert.match(r.stdout, /\bserver\b/, `${flag.join(" ")} mentions server`);
  }

  // command-specific help.
  for (const topic of ["sync", "server", "db:init", "db:migrate", "db:import-yahoo"]) {
    const r = await runCli(["help", topic]);
    assert.equal(r.code, 0, `help ${topic} exit code`);
    assert.match(r.stdout, /Usage:/, `help ${topic} shows usage`);
  }
  const importHelp = await runCli(["db:import-yahoo", "--help"]);
  assert.equal(importHelp.code, 0);
  assert.match(importHelp.stdout, /--source .* --target .* --dry-run/);
  assert.match(importHelp.stdout, /YAHOO_STOCK_MCP_SQLITE_PATH/);
  const syncHelp = await runCli(["sync", "--help"]);
  assert.equal(syncHelp.code, 0, "sync --help exit code");
  assert.match(syncHelp.stdout, /--symbol/, "sync --help mentions --symbol");
  assert.match(syncHelp.stdout, /--yahoo compact\|all/, "sync --help mentions exhaustive Yahoo mode");
  assert.match(syncHelp.stdout, /--strategy incremental\|full\|exhaustive/);

  const dryRun = await runCli(["sync", "--yahoo", "all", "--symbol", "AAPL", "--no-discover", "--dry-run"], {
    YAHOO_STOCK_MCP_SQLITE_PATH: "/definitely/not/used/dry-run.db",
  });
  assert.equal(dryRun.code, 0, `yahoo dry-run failed: ${dryRun.stderr}`);
  const dryPlan = JSON.parse(dryRun.stdout);
  assert.equal(dryPlan.manifest.strategy, "full");
  assert.ok(dryPlan.knownRequests > 100, "dry-run must expose the exhaustive task floor");
  assert.equal(dryPlan.byDataset.statements, 22);
  assert.ok(dryPlan.byDataset.series > 0, "full plans include series even without discovery");
  assert.equal(dryPlan.manifest.includeDiscovery, false);

  // unknown command -> error on stderr + exit 1.
  const bad = await runCli(["frobnicate"]);
  assert.equal(bad.code, 1, "unknown command exit code");
  assert.match(bad.stderr, /unknown command/, "unknown command message on stderr");

  // unknown help topic -> error + exit 1.
  const badTopic = await runCli(["help", "frobnicate"]);
  assert.equal(badTopic.code, 1, "unknown help topic exit code");
  assert.match(badTopic.stderr, /no help available/, "unknown help topic message on stderr");

  console.log("CLI tests OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
