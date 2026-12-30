/**
 * C1 acceptance tests for the SQLite-only storage skeleton.
 *
 * These run with no MySQL and no external services: a throwaway database file in a temp
 * directory is created, bootstrapped, re-bootstrapped, and probed for the contracts that
 * docs/SQLITE_MIGRATION_SPEC.md declares (types, collation, time, transaction, PRAGMA).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, withTransaction } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsxBin = resolve(root, "node_modules/.bin/tsx" + (process.platform === "win32" ? ".cmd" : ""));
const cliEntry = resolve(root, "src/cli.ts");

/** Canonical market-data tables plus Alpha catalog tables, excluding bookkeeping. */
const EXPECTED_TABLES = [
  "alpha_backtests",
  "alpha_dataset_parents",
  "alpha_dataset_partitions",
  "alpha_datasets",
  "alpha_models",
  "alpha_predictions",
  "alpha_provider_coverage",
  "analyst_actions",
  "analyst_forecasts",
  "company_events",
  "daily_bars",
  "dividends",
  "dividends_summary",
  "earnings",
  "earnings_trend",
  "financial_statements",
  "fund_holders",
  "holder_breakdown",
  "holders",
  "insider_transactions",
  "instrument_news",
  "instruments",
  "intraday_bars",
  "investing_statement_history",
  "news_articles",
  "options",
  "provider_snapshot_bindings",
  "provider_snapshots",
  "ratios",
  "recommendation_trend",
  "sector_members",
  "sectors",
  "short_interest",
  "sync_state",
  "yahoo_budget_attempts",
  "yahoo_budget_limits",
  "yahoo_capture_refs",
  "yahoo_captures",
  "yahoo_compat_sync",
  "yahoo_coverage",
  "yahoo_depth_queue",
  "yahoo_field_capabilities",
  "yahoo_field_mappings",
  "yahoo_field_registry",
  "yahoo_generation_files",
  "yahoo_generation_jobs",
  "yahoo_generation_leases",
  "yahoo_generation_partitions",
  "yahoo_generation_readers",
  "yahoo_generations",
  "yahoo_host_retry_at",
  "yahoo_input_objects",
  "yahoo_input_watermarks",
  "yahoo_inputs",
  "yahoo_intraday_evidence",
  "yahoo_library",
  "yahoo_market_sessions",
  "yahoo_member_versions",
  "yahoo_members",
  "yahoo_objects",
  "yahoo_observations",
  "yahoo_output_jobs",
  "yahoo_partition_rows",
  "yahoo_preflights",
  "yahoo_projection_receipts",
  "yahoo_runs",
  "yahoo_scheduler_state",
  "yahoo_schedules",
  "yahoo_scope_groups",
  "yahoo_scope_results",
  "yahoo_screen_evidence",
  "yahoo_series_plan",
  "yahoo_series_revisions",
  "yahoo_staging_rows",
  "yahoo_stock_refresh",
  "yahoo_sync_modes",
  "yahoo_tasks",
  "yahoo_template_versions",
  "yahoo_versions",
  "yahoo_warehouse_manifests",
  "yahoo_work_captures",
  "yahoo_work_claims",
  "yahoo_work_consumers",
  "yahoo_works",
];

const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-stock-mcp-sqlite-"));
const dbPath = resolve(tmp, "stocks.db");

function tableNames(conn: ReturnType<typeof openDatabase>): string[] {
  return conn.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row: any) => String(row.name));
}

function runCli(
  args: string[],
  env: Record<string, string> = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [tsxBin, cliEntry, ...args], {
      cwd: root,
      env: { ...process.env, YAHOO_STOCK_MCP_SQLITE_PATH: "", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err: any) {
    failures++;
    console.error(`FAIL  ${name}\n      ${err?.message ?? String(err)}`);
  }
}

try {
  // ---------------------------------------------------------------- bootstrap
  const conn = openDatabase(dbPath);
  const applied = applySqliteMigrations(conn);

  await check("baseline applies all migrations", () => {
    assert.deepEqual(applied, ["0001_initial", "0002_alpha_catalog", "0003_financial_value_basis", "0004_yahoo_full", "0005_yahoo_mode", "0006_yahoo_registry", "0007_yahoo_series_plan", "0008_yahoo_scopes", "0009_yahoo_work", "0010_yahoo_budgets", "0011_yahoo_members", "0012_yahoo_versions", "0013_yahoo_objects", "0014_retire_yahoo_leaves", "0015_yahoo_inputs", "0016_yahoo_generations", "0017_yahoo_warehouse", "0018_yahoo_work_reuse", "0019_yahoo_warehouse_source", "0020_yahoo_input_watermarks", "0021_yahoo_v6_hardening", "0022_yahoo_input_refs", "0023_yahoo_dispatch", "0024_yahoo_series_revisions", "0025_yahoo_dispatch_progress", "0026_yahoo_evidence", "0027_yahoo_jobs", "0028_yahoo_dispatch_outputs", "0029_yahoo_preflight", "0030_yahoo_refresh_identity", "0031_yahoo_projection_order", "0032_yahoo_projection_evidence", "0033_yahoo_shared_fields", "0034_yahoo_intraday_evidence", "0035_provider_snapshots", "0036_provider_quality", "0037_investing_provenance"]);
  });

  await check("terminal schema exposes 84 canonical market, Yahoo and Alpha tables", () => {
    const names = tableNames(conn).filter((n) => n !== "schema_migrations");
    assert.deepEqual(names, EXPECTED_TABLES, `table set mismatch: ${names.join(",")}`);
    assert.equal(names.length, 84);
  });

  await check("schema_migrations records version, name, checksum", () => {
    const row: any = conn.db.prepare("SELECT * FROM schema_migrations").get();
    assert.equal(row.version, "0001_initial");
    assert.equal(row.name, "initial");
    assert.match(row.checksum, /^[0-9a-f]{64}$/);
  });

  await check("a second bootstrap applies nothing and preserves existing rows", () => {
    conn.db.prepare("INSERT INTO sectors (sector_code, name, etf_symbol) VALUES (?, ?, ?)").run("XLE", "Energy", "XLE");
    const again = applySqliteMigrations(conn);
    assert.deepEqual(again, []);
    const row: any = conn.db.prepare("SELECT name FROM sectors WHERE sector_code = 'XLE'").get();
    assert.equal(row.name, "Energy");
    assert.equal(conn.db.prepare("SELECT COUNT(*) c FROM schema_migrations").get().c, 37);
  });

  await check("0031 preserves pre-migration options without inventing an observation time", () => {
    const old = openDatabase(resolve(tmp, "old-options.db"));
    try {
      applySqliteMigrations(old, loadSqliteMigrations().slice(0, 30));
      old.db.exec(`INSERT INTO options(instrument_id,contract_symbol,expiration,option_type,strike,last_price)
        VALUES(1,'AAPL261225C00010000','2026-12-25','CALL','10','42')`);
      assert.deepEqual(applySqliteMigrations(old), ["0031_yahoo_projection_order", "0032_yahoo_projection_evidence", "0033_yahoo_shared_fields", "0034_yahoo_intraday_evidence", "0035_provider_snapshots", "0036_provider_quality", "0037_investing_provenance"]);
      const row = old.db.prepare("SELECT last_price,yahoo_observed_at_ms FROM options").get();
      assert.equal(row?.last_price, "42");
      assert.equal(row?.yahoo_observed_at_ms, null);
      assert.deepEqual(applySqliteMigrations(old), []);
      assert.deepEqual(old.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      old.close();
    }
  });

  await check("0032 unifies UTC timestamps and preserves the existing canonical quote on collisions", () => {
    const old = openDatabase(resolve(tmp, "old-bars.db"));
    try {
      applySqliteMigrations(old, loadSqliteMigrations().slice(0, 31));
      old.db.exec(`INSERT INTO intraday_bars(instrument_id,ts,bar_interval,close,source) VALUES
        (1,'2024-01-02T14:30:00.000Z','1m','10','yahoo'),
        (1,'2024-01-02 14:30:00','1m','99','yahoo'),
        (1,'2024-01-02T14:30:00.000Z','5m','12','yahoo'),
        (1,'2024-01-02T14:31:00.000Z','1m','13','other')`);
      assert.deepEqual(applySqliteMigrations(old), ["0032_yahoo_projection_evidence", "0033_yahoo_shared_fields", "0034_yahoo_intraday_evidence", "0035_provider_snapshots", "0036_provider_quality", "0037_investing_provenance"]);
      assert.deepEqual(old.db.prepare("SELECT ts,bar_interval,close,yahoo_observed_at_ms FROM intraday_bars ORDER BY ts,bar_interval")
        .all().map(row => Object.values(row)), [
          ["2024-01-02 14:30:00", "1m", "99", null],
          ["2024-01-02 14:30:00", "5m", "12", null],
          ["2024-01-02T14:31:00.000Z", "1m", "13", null],
        ]);
      assert.deepEqual(applySqliteMigrations(old), []);
    } finally {
      old.close();
    }
  });

  await check("upgrade quarantines only prior Yahoo restated Total Revenue", () => {
    const old = openDatabase(resolve(tmp, "old-revenue.db"));
    try {
      applySqliteMigrations(old,loadSqliteMigrations().slice(0,5));
      old.db.exec(`INSERT INTO financial_statements(instrument_id,statement_type,period_type,period_end,field_name,value,currency,source,value_basis)
        VALUES (1,'INCOME','ANNUAL','2025-12-31','Total Revenue','182447000000','USD','yahoo','restated'),
          (2,'INCOME','ANNUAL','2025-12-31','Total Revenue','181847000000','USD','yahoo','reported'),
          (3,'INCOME','ANNUAL','2025-12-31','Total Revenue','181847000000','USD','investing','restated')`);
      applySqliteMigrations(old,loadSqliteMigrations().slice(0,7));
      assert.throws(() => applySqliteMigrations(old), /offline importer/);
      const rows=old.db.prepare("SELECT * FROM financial_statements ORDER BY instrument_id").all();
      assert.equal(rows[0].value,null);
      assert.equal(rows[0].unverified_yahoo_revenue,"182447000000");
      assert.equal(rows[1].value,"181847000000");
      assert.equal(rows[2].value,"181847000000");
    } finally {old.close();}
  });

  await check("financial basis survives upgrade from the two released migrations", () => {
    const legacyPath = resolve(tmp, "legacy-financial-basis.db");
    const legacy = openDatabase(legacyPath);
    try {
      const all = loadSqliteMigrations();
      assert.deepEqual(
        applySqliteMigrations(legacy, all.slice(0, 2)),
        ["0001_initial", "0002_alpha_catalog"]
      );
      legacy.db.prepare(
        "INSERT INTO financial_statements " +
        "(instrument_id, statement_type, period_type, period_end, field_name, value, currency, source) " +
        "VALUES (1, 'INCOME', 'ANNUAL', '2025-12-31', 'Total Revenue', 123.4500, 'USD', 'yahoo')"
      ).run();
      const v5 = all.slice(0, 7);
      assert.deepEqual(applySqliteMigrations(legacy, v5), v5.slice(2).map(m => m.version));
      assert.deepEqual(applySqliteMigrations(legacy, v5), []);
      assert.throws(() => applySqliteMigrations(legacy), /offline importer/);
      const legacyRow: any = legacy.db.prepare(
        "SELECT value, currency, value_basis FROM financial_statements WHERE field_name = 'Total Revenue'"
      ).get();
      assert.equal(legacyRow.value, "123.45");
      assert.equal(legacyRow.currency, "USD");
      assert.equal(legacyRow.value_basis, "unknown");
    } finally {
      legacy.close();
    }
  });

  // ---------------------------------------------------------------- PRAGMA policy
  await check("PRAGMA journal_mode = wal is actually in effect", () => {
    const mode = conn.db.prepare("PRAGMA journal_mode").get() as any;
    assert.equal(String(Object.values(mode)[0]).toLowerCase(), "wal");
  });

  await check("PRAGMA foreign_keys = ON and busy_timeout = 5000 are in effect", () => {
    assert.equal((conn.db.prepare("PRAGMA foreign_keys").get() as any).foreign_keys, 1);
    assert.equal((conn.db.prepare("PRAGMA busy_timeout").get() as any).timeout, 5000);
  });

  // ---------------------------------------------------------------- transactions
  await check("withTransaction commits on success and rolls back on throw", () => {
    withTransaction(conn, () => {
      conn.db.prepare("INSERT INTO instruments (symbol, name) VALUES (?, ?)").run("TST", "Test");
    });
    assert.equal(conn.db.prepare("SELECT COUNT(*) c FROM instruments WHERE symbol='TST'").get().c, 1);

    assert.throws(() =>
      withTransaction(conn, () => {
        conn.db.prepare("INSERT INTO instruments (symbol, name) VALUES (?, ?)").run("ROLL", "Rollback");
        throw new Error("boom");
      })
    );
    assert.equal(conn.db.prepare("SELECT COUNT(*) c FROM instruments WHERE symbol='ROLL'").get().c, 0);
  });

  await check("a failed statement inside a transaction leaves no partial batch", () => {
    assert.throws(() =>
      withTransaction(conn, () => {
        conn.db.prepare("INSERT INTO instruments (symbol, name) VALUES (?, ?)").run("BATCH1", "B1");
        // invalid enum value -> CHECK constraint violation
        conn.db
          .prepare("INSERT INTO company_events (instrument_id, event_type, event_date) VALUES (?, ?, ?)")
          .run(1, "NOT_AN_EVENT", "2026-01-01");
      })
    );
    assert.equal(conn.db.prepare("SELECT COUNT(*) c FROM instruments WHERE symbol='BATCH1'").get().c, 0);
  });

  // ---------------------------------------------------------------- updated_at
  await check("updated_at trigger advances on UPDATE and respects an explicit value", async () => {
    const before: any = conn.db.prepare("SELECT updated_at FROM sectors WHERE sector_code='XLE'").get();
    await sleep(1100);
    conn.db.prepare("UPDATE sectors SET name = ? WHERE sector_code = 'XLE'").run("Energy Sector");
    const after: any = conn.db.prepare("SELECT updated_at FROM sectors WHERE sector_code='XLE'").get();
    assert.notEqual(after.updated_at, before.updated_at, "trigger did not advance updated_at");

    const sticky = "2001-02-03 04:05:06";
    conn.db.prepare("UPDATE sectors SET name = ?, updated_at = ? WHERE sector_code = 'XLE'").run("E2", sticky);
    const explicit: any = conn.db.prepare("SELECT updated_at FROM sectors WHERE sector_code='XLE'").get();
    assert.equal(explicit.updated_at, sticky, "trigger clobbered an explicit updated_at");
  });

  // ---------------------------------------------------------------- collation contract
  await check("machine identifiers compare case-insensitively (NOCASE)", () => {
    conn.db.prepare("INSERT INTO instruments (symbol, name) VALUES (?, ?)").run("AAPL", "Apple");
    assert.throws(
      () => conn.db.prepare("INSERT INTO instruments (symbol, name) VALUES (?, ?)").run("aapl", "Apple lowercase"),
      /UNIQUE/i
    );
    assert.equal(conn.db.prepare("SELECT COUNT(*) c FROM instruments WHERE symbol = 'aapl'").get().c, 1);
  });

  await check("person/organisation names stay BINARY (no case or accent folding)", () => {
    const ins = conn.db.prepare(
      "INSERT INTO insider_transactions (instrument_id, transaction_date, insider_name, transaction_text) VALUES (?, ?, ?, ?)"
    );
    ins.run(1, "2026-01-02", "José García", "Buy");
    ins.run(1, "2026-01-02", "Jose Garcia", "Buy"); // accent-stripped => distinct
    ins.run(1, "2026-01-02", "BlackRock", "Sell");
    ins.run(1, "2026-01-02", "BLACKROCK", "Sell"); // case variant => distinct
    assert.equal(
      conn.db.prepare("SELECT COUNT(*) c FROM insider_transactions WHERE instrument_id = 1").get().c,
      4
    );
    // exact duplicate still rejected
    assert.throws(() => ins.run(1, "2026-01-02", "BlackRock", "Sell"), /UNIQUE/i);
  });

  // ---------------------------------------------------------------- type contracts
  await check("DECIMAL values round-trip as exact TEXT (no float coercion)", () => {
    conn.db.prepare("INSERT INTO ratios (instrument_id, metric, as_of, value) VALUES (?, ?, ?, ?)").run(
      1,
      "pe",
      "2026-01-02",
      "10.5000"
    );
    const row: any = conn.db.prepare("SELECT value FROM ratios WHERE metric='pe'").get();
    assert.equal(row.value, "10.5000");
    assert.equal(typeof row.value, "string");

    conn.db.prepare("UPDATE ratios SET value = ? WHERE metric='pe'").run("123456789012345678901234.0001");
    assert.equal(
      conn.db.prepare("SELECT value FROM ratios WHERE metric='pe'").get().value,
      "123456789012345678901234.0001"
    );
  });

  await check("BIGINT beyond 2^53 fails loudly by default and is readable with setReadBigInts", () => {
    conn.db
      .prepare("INSERT INTO daily_bars (instrument_id, trade_date, volume) VALUES (?, ?, ?)")
      .run(1, "2026-01-02", 9007199254740993n);

    assert.throws(
      () => conn.db.prepare("SELECT volume FROM daily_bars WHERE trade_date='2026-01-02'").get(),
      /too large to be represented/i
    );

    const stmt = conn.db.prepare("SELECT volume FROM daily_bars WHERE trade_date='2026-01-02'");
    stmt.setReadBigInts(true);
    const row: any = stmt.get();
    assert.equal(typeof row.volume, "bigint");
    assert.equal(row.volume.toString(), "9007199254740993");
  });

  await check("ENUM columns are enforced via CHECK", () => {
    assert.throws(
      () =>
        conn.db
          .prepare("INSERT INTO options (instrument_id, contract_symbol, expiration, option_type, strike) VALUES (?,?,?,?,?)")
          .run(1, "AAPL260116C00100000", "2026-01-16", "STRADDLE", "100.0000"),
      /CHECK/i
    );
  });

  await check("generated key columns mirror the MySQL normalization", () => {
    conn.db
      .prepare(
        "INSERT INTO analyst_actions (instrument_id, action_date, firm, to_grade, source) VALUES (?,?,?,?,?)"
      )
      .run(1, "2026-01-02", null, "Buy", "yahoo");
    const row: any = conn.db.prepare("SELECT firm_key, to_grade_key FROM analyst_actions").get();
    assert.equal(row.firm_key, "");
    assert.equal(row.to_grade_key, "Buy");
  });

  // ---------------------------------------------------------------- checksum integrity
  await check("editing an already-applied migration is rejected", () => {
    conn.db.prepare("UPDATE schema_migrations SET checksum = 'deadbeef' WHERE version = '0001_initial'").run();
    assert.throws(() => applySqliteMigrations(conn), /checksum changed/);
    conn.db
      .prepare("UPDATE schema_migrations SET checksum = ? WHERE version = '0001_initial'")
      .run(loadSqliteMigrations()[0].checksum);
  });

  conn.close();

  await check("0005 upgrades an existing Yahoo archive without changing registered symbols or runs", () => {
    const old = openDatabase(resolve(tmp, "upgrade.db"));
    try {
      assert.equal(loadSqliteMigrations()[3].checksum, "42cd6370c13e06baf783b042128228051da6a4b4621f6b3df5550aa177dcba23");
      applySqliteMigrations(old, loadSqliteMigrations().slice(0, 4));
      old.db.exec(`
        INSERT INTO instruments(symbol, name) VALUES ('OLD', 'Old Corp');
        INSERT INTO yahoo_runs(id, manifest_json, catalog_version, status, started_at, updated_at)
          VALUES ('old', '{}', 'test', 'paused', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      `);
      const backup = resolve(tmp, "before-0005.db");
      old.db.prepare("VACUUM INTO ?").run(backup);
      const migration = loadSqliteMigrations()[4];
      const invalid = { ...migration, sql: migration.sql + "\nSELECT * FROM nonexistent_table;" };
      assert.throws(() => applySqliteMigrations(old, [invalid]), /0005_yahoo_mode failed/);
      assert.equal(tableNames(old).includes("yahoo_sync_modes"), false);
      assert.throws(() => old.db.prepare("SELECT retry_at_ms FROM yahoo_runs"), /no such column/);
      assert.deepEqual(applySqliteMigrations(old, loadSqliteMigrations().slice(4, 7)), ["0005_yahoo_mode", "0006_yahoo_registry", "0007_yahoo_series_plan"]);
      assert.throws(() => applySqliteMigrations(old), /cannot upgrade a v5 database in place/);
      const restored = openDatabase(backup);
      try {
        assert.deepEqual(applySqliteMigrations(restored, loadSqliteMigrations().slice(0, 4)), []);
        assert.equal(restored.db.prepare("SELECT symbol FROM instruments").get()?.symbol, "OLD");
        assert.equal(restored.db.prepare("SELECT status FROM yahoo_runs").get()?.status, "paused");
        assert.equal(tableNames(restored).includes("yahoo_sync_modes"), false);
        assert.equal(restored.db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
      } finally {
        restored.close();
      }
      assert.equal(old.db.prepare("SELECT symbol FROM instruments").get()?.symbol, "OLD");
      assert.equal(old.db.prepare("SELECT status FROM yahoo_runs").get()?.status, "paused");
      assert.equal(old.db.prepare("SELECT retry_at_ms FROM yahoo_runs").get()?.retry_at_ms, 0);
    } finally {
      old.close();
    }
  });

  // ---------------------------------------------------------------- CLI integration
  const cliDb = resolve(tmp, "cli.db");
  await check("db:init --sqlite bootstraps, then reports up to date on re-run", async () => {
    const first = await runCli(["db:init", "--sqlite", cliDb]);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /migrations applied: 0001_initial/);

    const second = await runCli(["db:init", "--sqlite", cliDb]);
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /already up to date/);
  });

  await check("db:init defaults to SQLite now that MySQL is gone", async () => {
    const res = await runCli(["db:init"], { YAHOO_STOCK_MCP_SQLITE_PATH: resolve(tmp, "default-init.db") });
    assert.equal(res.code, 0, `expected success, got:\n${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /sqlite schema ready/);
  });

  await check("a leftover MySQL configuration is a hard error, not a silent empty database", async () => {
    const res = await runCli(["db:init"], {
      YAHOO_STOCK_MCP_DATABASE_URL: "mysql://nobody:nobody@127.0.0.1:1/nope",
      YAHOO_STOCK_MCP_SQLITE_PATH: resolve(tmp, "legacy-config.db"),
    });
    assert.notEqual(res.code, 0, "must refuse to start");
    assert.match(res.stderr, /no longer uses MySQL/, "the error must explain the switch");
    assert.doesNotMatch(res.stdout, /sqlite schema/, "it must not quietly bootstrap an empty database");
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\nsqlite bootstrap tests: ${failures} failure(s)`);
  process.exit(1);
}
console.log("\nsqlite bootstrap tests: all checks passed");
