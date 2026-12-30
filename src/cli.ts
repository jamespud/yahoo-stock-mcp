#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { publicDataCli } from "./services/public-data.js";
import { validateManifest } from "./services/yahoo-full.service.js";
import { execute as executeYahooCommand, recheckDisputes, type CommandResult, schedule, probe as probeYahoo } from "./services/yahoo-command.js";
import { rememberSelection, resolveTargets, syncCompatibility } from "./services/yahoo-sync-mode.js";
import type { Manifest } from "./providers/yahoo-contracts.js";
import { stockPlan } from "./services/yahoo-stock-refresh.js";
import { summarizeBatchSyncStatus, syncSectors, type IntradayInterval } from "./services/sync.service.js";
import { compareProviders, readProvider, syncProvider, yahooDetails } from "./services/provider-data.js";
import { startMcpServer } from "./mcp/server.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "./package-meta.js";
import { openDatabase } from "./storage/database.js";
import { checkRuntimeSchema, initSqliteSchema, SchemaUpgradeRequired } from "./storage/migrations.js";

const INTRADAY_INTERVALS = ["1m", "5m", "15m", "30m", "60m"] as const;

const NAME = PACKAGE_NAME;
const VERSION = PACKAGE_VERSION;

const GENERAL_HELP = `yahoo-stock-mcp — Yahoo Finance + Investing.com stock data MCP server

Usage:
  ${NAME} <command> [options]
  ${NAME} -h | --help
  ${NAME} -v | --version

Commands:
  server                 Start the MCP server over stdio (default with no arguments)
  db:init                Create the database if missing, then bootstrap schema + migrations
  db:migrate             Apply pending migrations to a v6 database
  db:import-yahoo        Upgrade a 0.5.x SQLite snapshot into a separate directory
  sync                   Pull stock data from Yahoo Finance / Investing.com into SQLite
  provider               Sync or read provider snapshots and compare financial statements
  schedule               Run explicit bounded foreground Yahoo scheduling slices
  probe                  Run read-only Yahoo market diagnostics without business writes
  public-data            Sync, verify and read standalone public data snapshots
  analytics              Check, build or query the optional versioned Yahoo warehouse
  version                Print the version number
  help [command]         Show general help, or help for a specific command

Options:
  -h, --help             Show this help
  -v, --version          Print the version number

Run '${NAME} help <command>' for command-specific help.

Examples:
  ${NAME} --version
  ${NAME} sync --symbol NVDA --full --yahoo compact
  ${NAME} sync --all --full --yahoo compact
  ${NAME} sync --sectors
  ${NAME} server`;

const SYNC_HELP = `Sync stock data from Yahoo Finance / Investing.com into the local SQLite database.

Usage:
  ${NAME} sync --symbol <SYMBOL> [--full|--incremental] [--yahoo compact|all] [--intraday <interval>]
  ${NAME} sync --symbol <SYMBOL> --strategy <strategy> [--dry-run]
  ${NAME} sync --all [--full|--incremental] [--yahoo compact|all] [--intraday <interval>]
  ${NAME} sync --yahoo all --market US,HK [--strategy <strategy>] [--dry-run]
  ${NAME} sync --yahoo all --manifest <path> [--strategy <strategy>] [--dry-run]
  ${NAME} sync --symbol <SYMBOL> --recheck-disputes --max-requests N [--max-bytes B] [--dry-run]
  ${NAME} sync --yahoo all --resume <runId> [--max-requests N] [--max-bytes B]
  ${NAME} sync --sectors [--no-members]

Options:
  --symbol <SYMBOL>     Sync a single symbol
  --all                 Sync every symbol already stored in the database
  --sectors             Sync the 11 GICS sector ETFs + their top holdings (rotation data)
  --no-members          With --sectors, skip the top-holdings members sync
  --full                Full sync; defaults to Yahoo all unless --yahoo compact is explicit
  --incremental         Inherit the last Yahoo mode per symbol and request incremental sync
  --yahoo compact|all   V6 capture scope: compact = core datasets, all = broad coverage
  --strategy incremental|full|exhaustive
                        Select Yahoo all and set its capture strategy (default full)
  --manifest <path>     JSON manifest for Yahoo all capture
  --market US,HK        Capture explicit Yahoo market scopes without symbol fanout
  --universe US,HK      Enumerate Yahoo screener universes and expand every discovered symbol
  --recheck-disputes    Recheck disputed regular 5m bars against fresh 1m bars
  --resume <runId>      Continue a paused Yahoo run or paired recheck
  --discover            Enable public page/script discovery (default in all mode)
  --no-discover         Disable dynamic discovery but keep the complete built-in catalog
  --max-requests N      Stop and return a resume id after N actual HTTP requests
  --max-bytes B         Stop and return a resume id after B archived business bytes
  --stream-seconds N    Capture a bounded public Yahoo WebSocket push window
  --dry-run             Plan a new run without network or database writes
                        Explicit budgets skip legacy Yahoo and Investing sync
  --intraday <int>      Also pull minute bars: ${INTRADAY_INTERVALS.join(" | ")} (default 15m)

Examples:
  ${NAME} sync --symbol NVDA --full
  ${NAME} sync --symbol AAPL --strategy exhaustive --dry-run
  ${NAME} sync --yahoo all --manifest ./manifest.json --dry-run
  ${NAME} sync --yahoo all --resume <runId>
  ${NAME} sync --sectors`;

const SCHEDULE_HELP = `Run explicit bounded foreground Yahoo scheduling slices.

Usage:
  ${NAME} schedule --manifest <path> --max-requests N | --max-bytes B [--cycles N] [--dry-run]

Continuous scheduling requires an explicit market or universe scope and at
least one budget ceiling. Server startup never starts a scheduler.`;

const PROBE_HELP = `Run bounded read-only Yahoo market diagnostics.

Usage:
  ${NAME} probe --market <REGION> [--max-requests N] [--max-bytes B]

The command does not write business snapshots or expand capture budgets. It checks live
Yahoo responses and reports missing business values and access limits.`;

const SERVER_HELP = `Start the MCP server over stdio.

MCP clients (Claude Desktop, Cursor, Codex, ...) launch this server with:
  "command": "${NAME}", "args": ["server"]

Usage:
  ${NAME} server`;

const DBINIT_HELP = `Initialise the local SQLite database.

The SQLite database file defaults to a per-user data directory
($XDG_DATA_HOME/yahoo-stock-mcp/stocks.db on Linux, ~/Library/Application Support on macOS,
%APPDATA% on Windows); override it with YAHOO_STOCK_MCP_SQLITE_PATH or --sqlite.

For a populated 0.5.x database, see ${NAME} help db:import-yahoo.

Usage:
  ${NAME} db:init
  ${NAME} db:init --sqlite /path/to/stocks.db`;

const DBMIGRATE_HELP = `Apply pending versioned migrations to a v6 database.

Use db:init for a new database. For 0.5.x data, see ${NAME} help db:import-yahoo.
Migration files in db/sqlite/migrations are verified against schema_migrations.

Usage:
  ${NAME} db:migrate [--sqlite <path>]`;

const DBIMPORT_HELP = `Upgrade a SQLite snapshot with migrations 0001 through 0007 into a new directory.
Stop writers and keep a consistent backup. The source remains unchanged.

Usage:
  ${NAME} db:import-yahoo --source old.db --target ./v6-import --dry-run
  ${NAME} db:import-yahoo --source old.db --target ./v6-import

The preview estimates space. The actual import keeps the source filename.
After verifying sealed=true, set YAHOO_STOCK_MCP_SQLITE_PATH in the shell and MCP client
to the absolute path of ./v6-import/old.db and restart the server.`;

const HELP_TOPICS: Record<string, string> = {
  "": GENERAL_HELP,
  help: GENERAL_HELP,
  sync: SYNC_HELP,
  provider: `Usage: ${NAME} provider sync|read|compare|details --request '<json>' [--sqlite <path>]
  sync    {"dataset":"daily","symbol":"AAPL","from":"2026-01-01","to":"2026-02-01"} (direct, experimental, exclusive to)
  sync    {"dataset":"daily","symbol":"AAPL","page":{"url":"...","text":"..."}} (Investing US daily table)
  read    {"dataset":"daily","symbol":"AAPL","view":"series"}
  sync    {"dataset":"quote","symbol":"AAPL"} (latest Investing GraphQL quote)
  read    {"dataset":"quote","symbol":"AAPL","view":"prices"} (local observations only)
  sync    {"dataset":"snapshot","symbol":"AAPL"} or Yahoo ratings, news, pressrelease, all,
          economic_event, ipo_info or splits (market calendars require from and exclusive to)
  sync    {"dataset":"snapshot","symbol":"AAPL","replaySnapshotId":12} (offline, newest only)
  read    {"dataset":"snapshot","symbol":"AAPL","view":"history"}
  details {"runId":"...","symbol":"AAPL","view":"sp_earnings"}
  compare {"symbol":"AAPL","metric":"revenue","period":"ANNUAL"}`,
  schedule: SCHEDULE_HELP,
  probe: PROBE_HELP,
  "public-data": `Usage: ${NAME} public-data <sync|verify|read|catalog|query> --help
  ${NAME} public-data sync ./snapshots/market --only cboe french
  ${NAME} public-data verify ./snapshots/market
  ${NAME} public-data catalog ./snapshots
  ${NAME} public-data query ./snapshots --request '{"snapshot":"market","dataset":"cboe","key":"VIX"}'`,
  analytics: "Usage: ${NAME} analytics check | build --input-id <id> | query --generation-id <id> --request '<json>'",
  server: SERVER_HELP,
  "db:init": DBINIT_HELP,
  "db:migrate": DBMIGRATE_HELP,
  "db:import-yahoo": DBIMPORT_HELP,
};

function printHelp(topic = ""): void {
  console.log(HELP_TOPICS[topic] ?? GENERAL_HELP);
}

function printVersion(): void {
  console.log(`${NAME} ${VERSION}`);
}

interface SyncArgs {
  cmd: string;
  symbol?: string;
  market?: string;
  all: boolean;
  full: boolean;
  incremental: boolean;
  strategy?: Manifest["strategy"];
  yahoo?: "compact" | "all";
  manifest?: string;
  universe?: string[];
  resume?: string;
  discover?: boolean;
  dryRun: boolean;
  recheckDisputes?: boolean;
  maxRequests?: number;
  maxBytes?: number;
  streamSeconds?: number;
  cycles?: number;
  sectors: boolean;
  sectorMembers: boolean;
  intraday?: IntradayInterval;
  sqlite?: string;
  help: boolean;
}

function positiveIntegerFlag(flag: string, raw: string | undefined): number {
  const n = Number(raw);
  if (!raw || !Number.isSafeInteger(n) || n <= 0) {
    console.error(`${flag} requires a positive integer`);
    process.exit(1);
  }
  return n;
}

function parseArgs(args: string[]): SyncArgs {
  const cmd = args[0] ?? "server";
  const opts: SyncArgs = {
    cmd, all: false, full: false, incremental: false, dryRun: false,
    sectors: false, sectorMembers: true, help: false,
  };
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (cmd === "sync" || cmd === "schedule") {
      const key = a.startsWith("--sqlite=") ? "--sqlite" : a;
      if (seen.has(key)) throw new Error(`duplicate ${cmd} option: ` + key);
      seen.add(key);
      if (["--symbol", "--market", "--manifest", "--resume", "--universe", "--cycles"].includes(a) &&
          (!args[i + 1]?.trim() || args[i + 1].startsWith("-"))) {
        throw new Error(a + " requires a value");
      }
    }
    if (a === "--symbol" && args[i + 1]) opts.symbol = args[++i].trim();
    else if (a === "--market" && args[i + 1]) opts.market = args[++i].trim();
    else if (a === "--all") opts.all = true;
    else if (a === "--full") opts.full = true;
    else if (a === "--incremental") opts.incremental = true;
    else if (a === "--strategy") {
      if (cmd !== "sync") throw new Error("--strategy requires sync");
      const strategy = args[++i];
      if (strategy !== "incremental" && strategy !== "full" && strategy !== "exhaustive") {
        throw new Error("--strategy requires incremental, full or exhaustive");
      }
      opts.strategy = strategy;
    } else if (a === "--yahoo") {
      const mode = args[++i];
      if (mode !== "compact" && mode !== "all") {
        console.error("--yahoo requires compact or all");
        process.exit(1);
      }
      opts.yahoo = mode;
    } else if (a === "--manifest" && args[i + 1]) opts.manifest = args[++i];
    else if (a === "--universe" && args[i + 1]) opts.universe = args[++i].split(",").map((v) => v.trim()).filter(Boolean);
    else if (a === "--resume" && args[i + 1]) opts.resume = args[++i];
    else if (a === "--discover") opts.discover = true;
    else if (a === "--no-discover") opts.discover = false;
    else if (a === "--recheck-disputes" && cmd === "sync") opts.recheckDisputes = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--max-requests") opts.maxRequests = positiveIntegerFlag(a, args[++i]);
    else if (a === "--max-bytes") opts.maxBytes = positiveIntegerFlag(a, args[++i]);
    else if (a === "--stream-seconds") opts.streamSeconds = positiveIntegerFlag(a, args[++i]);
    else if (a === "--cycles") opts.cycles = positiveIntegerFlag(a, args[++i]);
    else if (a === "--sectors") opts.sectors = true;
    else if (a === "--no-members") opts.sectorMembers = false;
    else if (a === "--sqlite") opts.sqlite = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : ":default:";
    else if (a.startsWith("--sqlite=")) opts.sqlite = a.slice("--sqlite=".length) || ":default:";
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--intraday") {
      const iv = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : "15m";
      if (!(INTRADAY_INTERVALS as readonly string[]).includes(iv)) {
        console.error(`invalid intraday interval: ${iv} (use ${INTRADAY_INTERVALS.join("/")})`);
        process.exit(1);
      }
      opts.intraday = iv as IntradayInterval;
    } else if (cmd === "sync") throw new Error("unknown sync option: " + a);
  }
  if (cmd === "schedule" && !opts.help) {
    const allowed = new Set(["--manifest", "--max-requests", "--max-bytes", "--cycles", "--sqlite", "--dry-run"]);
    for (const key of seen) if (!allowed.has(key)) throw new Error("unknown schedule option: " + key);
  }
  if (cmd === "sync" && !opts.help) {
    if (opts.full && opts.incremental) {
      throw new Error("--full and --incremental are mutually exclusive");
    }
    if (opts.strategy && ((opts.full && opts.strategy === "incremental") ||
        (opts.incremental && opts.strategy !== "incremental"))) {
      throw new Error("--strategy conflicts with --full or --incremental");
    }
    if (seen.has("--discover") && seen.has("--no-discover")) throw new Error("conflicting discovery options");
    if (opts.universe && !opts.universe.length) throw new Error("--universe requires a region");
    const scopes = [opts.symbol, opts.all, opts.sectors, opts.manifest, opts.resume, opts.market].filter(Boolean);
    if (scopes.length > 1 || (opts.universe && scopes.length && !opts.symbol)) {
      throw new Error("conflicting sync scopes");
    }
    if (!opts.sectors && !opts.sectorMembers) throw new Error("--no-members requires --sectors");
    if (opts.recheckDisputes) {
      if (!opts.symbol) throw new Error("--recheck-disputes requires --symbol");
      const allowed = ["--symbol", "--recheck-disputes", "--sqlite", "--max-requests", "--max-bytes", "--dry-run"];
      for (const key of seen) if (!allowed.includes(key)) throw new Error("unsupported recheck option: " + key);
    }
    if (opts.sectors || opts.resume) {
      const allowed = opts.sectors ? ["--sectors", "--no-members"] : ["--resume", "--yahoo", "--max-requests", "--max-bytes"];
      for (const key of seen) {
        if (key !== "--sqlite" && !allowed.includes(key)) throw new Error("unsupported sync combination: " + key);
      }
    }
    if (opts.yahoo === "compact" && (opts.resume || opts.manifest || opts.universe || opts.market || opts.strategy || opts.discover || opts.streamSeconds)) {
      throw new Error("this selection requires Yahoo all mode");
    }
  }
  return opts;
}

/**
 * Resolve the database path for `db:init`: an explicit `--sqlite <path>`, else
 * YAHOO_STOCK_MCP_SQLITE_PATH, else a conventional per-user data location.
 */
function resolveSqlitePath(flag: string | undefined): string {
  const envPath = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  if (flag && flag !== ":default:") return flag;
  if (envPath) return envPath;
  return defaultSqlitePath();
}

function defaultSqlitePath(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ".";
  if (process.platform === "win32") {
    const base = process.env.APPDATA ?? home;
    return `${base}/yahoo-stock-mcp/stocks.db`;
  }
  if (process.platform === "darwin") {
    return `${home}/Library/Application Support/yahoo-stock-mcp/stocks.db`;
  }
  const base = process.env.XDG_DATA_HOME ?? `${home}/.local/share`;
  return `${base}/yahoo-stock-mcp/stocks.db`;
}

async function main() {
  const args = process.argv.slice(2);

  // Global flags (before any command).
  if (args[0] === "-h" || args[0] === "--help") {
    printHelp();
    return;
  }
  if (args[0] === "-v" || args[0] === "--version") {
    printVersion();
    return;
  }

  if (args[0] === "public-data") {
    if (!args[1] || args[1] === "--help" || args[1] === "-h") printHelp("public-data");
    else process.exitCode = await publicDataCli(args.slice(1));
    return;
  }

  const {
    cmd, symbol, market, all, full, incremental, strategy, yahoo, manifest, universe, resume, discover, dryRun, maxRequests, maxBytes,
    streamSeconds, cycles, sectors, sectorMembers, intraday, sqlite, help, recheckDisputes: recheck,
  } = parseArgs(args);

  if (!help && (cmd === "sync" || cmd === "schedule" || cmd === "server" ||
      (cmd === "analytics" && ["build", "query"].includes(args[1])))) {
    if ((cmd === "sync" || cmd === "schedule") && sqlite && sqlite !== ":default:") {
      process.env.YAHOO_STOCK_MCP_SQLITE_PATH = sqlite;
    }
    checkRuntimeSchema(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
  }

  const valueAfter = (flag: string) => {
    const index = args.indexOf(flag);
    if (index < 0) return undefined;
    const value = args[index + 1];
    if (!value || value.startsWith("--") || args.lastIndexOf(flag) !== index) {
      throw new Error(`${flag} requires a single value`);
    }
    return value;
  };
  switch (cmd) {
    case "version":
      printVersion();
      return;

    case "help": {
      const topic = args[1];
      if (!topic) {
        printHelp();
        return;
      }
      if (topic in HELP_TOPICS) {
        printHelp(topic);
        return;
      }
      console.error(`no help available for: ${topic}`);
      printHelp();
      process.exitCode = 1;
      return;
    }

    case "db:init": {
      if (help) {
        printHelp("db:init");
        return;
      }
      // SQLite is the only backend; --sqlite just overrides the default file location.
      const sqlitePath = resolveSqlitePath(sqlite);
      {
        const { openDatabase } = await import("./storage/database.js");
        const { initSqliteSchema } = await import("./storage/migrations.js");
        const conn = openDatabase(sqlitePath);
        try {
          const applied = initSqliteSchema(conn);
          console.log(
            applied.length
              ? `sqlite schema ready at ${conn.path}; migrations applied: ${applied.join(", ")}`
              : `sqlite schema already up to date at ${conn.path}`
          );
        } finally {
          conn.close();
        }
        break;
      }
    }

    case "schedule": {
      if (help) {
        printHelp("schedule");
        return;
      }
      if (!manifest) {
        console.error("schedule requires --manifest <path>");
        process.exitCode = 1;
        return;
      }
      const raw = validateManifest(JSON.parse(readFileSync(manifest, "utf8")));
      if (!raw.regions?.length && !raw.universe?.length) {
        console.error("schedule requires an explicit market or universe scope");
        process.exitCode = 1;
        return;
      }
      if (maxRequests === undefined && maxBytes === undefined) {
        console.error("schedule requires --max-requests or --max-bytes");
        process.exitCode = 1;
        return;
      }
      const last = dryRun
        ? await executeYahooCommand(raw, {maxRequests, maxBytes, dryRun: true, scheduledPreview: true})
        : await schedule(raw, {maxRequests,maxBytes}, cycles);
      console.log(JSON.stringify(last, null, 2));
      process.exitCode = last?.exitCode ?? 1;
      break;
    }

    case "probe": {
      if (help) {
        printHelp("probe");
        return;
      }
      if (!market) {
        console.error("probe requires --market <REGION>");
        process.exitCode = 1;
        return;
      }
      if (sqlite && sqlite !== ":default:") process.env.YAHOO_STOCK_MCP_SQLITE_PATH = sqlite;
      const result = await probeYahoo(market, {maxRequests, maxBytes});
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.status === "complete" ? 0 : result.status === "failed" ? 1 : 2;
      break;
    }

    case "analytics": {
      const operation = args[1];
      const { checkWarehouse, buildWarehouse, queryWarehouse } = await import("./quant/warehouse.js");
      if (operation === "check") {
        console.log(JSON.stringify({ available: await checkWarehouse() }, null, 2));
      } else if (operation === "build") {
        const inputId = valueAfter("--input-id");
        if (!inputId) throw new Error("analytics build requires --input-id");
        const result = await buildWarehouse(inputId, valueAfter("--job-id"));
        console.log(JSON.stringify(result, null, 2));
        if (result.status === "failed") process.exitCode = 1;
      } else if (operation === "query") {
        const generationId = valueAfter("--generation-id");
        const raw = valueAfter("--request");
        if (!generationId) throw new Error("analytics query requires --generation-id");
        console.log(JSON.stringify(await queryWarehouse(generationId, raw ? JSON.parse(raw) : {}), null, 2));
      } else {
        console.error("analytics requires check, build or query");
        process.exitCode = 1;
      }
      break;
    }

    case "db:backup-yahoo":
      if (help) {
        printHelp("db:backup-yahoo");
        return;
      }
      {
        const root = valueAfter("--root");
        const target = valueAfter("--target");
        if (!root || !target) {
          console.error("db:backup-yahoo requires --root <dir> and --target <dir>");
          process.exitCode = 1;
          break;
        }
        const { backup } = await import("./storage/yahoo-maintenance.js");
        console.log(await backup(root, target));
      }
      break;

    case "db:restore-yahoo":
      if (help) {
        printHelp("db:restore-yahoo");
        return;
      }
      {
        const backupDir = valueAfter("--backup");
        const target = valueAfter("--target");
        if (!backupDir || !target) {
          console.error("db:restore-yahoo requires --backup <dir> and --target <dir>");
          process.exitCode = 1;
          break;
        }
        const { restore } = await import("./storage/yahoo-maintenance.js");
        await restore(backupDir, target);
      }
      break;

    case "db:import-yahoo":
      if (help) {
        printHelp("db:import-yahoo");
        return;
      }
      {
        const source = valueAfter("--source");
        const target = valueAfter("--target");
        if (!source || !target) {
          console.error("db:import-yahoo requires --source <file> and --target <dir>");
          process.exitCode = 1;
          break;
        }
        const { importV5 } = await import("./storage/yahoo-import.js");
        const dryRun = args.includes("--dry-run");
        const report = await importV5(source, target, dryRun);
        console.log(JSON.stringify(report, null, 2));
      }
      break;

    case "db:migrate":
      if (help) {
        printHelp("db:migrate");
        return;
      }
      {
        const conn = openDatabase(resolveSqlitePath(sqlite));
        try {
          const applied = initSqliteSchema(conn);
          console.log(applied.length ? `migrations applied: ${applied.join(", ")}` : "migrations up to date");
        } finally {
          conn.close();
        }
      }
      break;

    case "provider": {
      if (help) { printHelp("provider"); return; }
      const op = args[1];
      if (!["sync", "read", "compare", "details"].includes(op) || ![4, 6].includes(args.length) ||
          !args.includes("--request") ||
          args.slice(2).some((v, i) => i % 2 === 0 && !["--request", "--sqlite"].includes(v)))
        throw Error(HELP_TOPICS.provider);
      const file = valueAfter("--sqlite");
      if (file) process.env.YAHOO_STOCK_MCP_SQLITE_PATH = file;
      checkRuntimeSchema(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
      const input = JSON.parse(valueAfter("--request")!);
      const result = op === "sync" ? await syncProvider(input)
        : op === "compare" ? await compareProviders(input)
        : op === "details" ? await yahooDetails(input) : await readProvider(input);
      console.log(JSON.stringify(result, null, 2));
      if ("status" in result && result.status !== "success") process.exitCode = result.status === "failed" ? 1 : 2;
      break;
    }
    case "sync":
      if (help) {
        printHelp("sync");
        return;
      }
      if (recheck) {
        const result = await recheckDisputes(symbol!, { dryRun, maxRequests, maxBytes });
        console.log(JSON.stringify(result, null, 2));
        process.exitCode = result.exitCode;
        break;
      }
      if (sectors) {
        const r = await syncSectors({ members: sectorMembers });
        console.log(`sync --sectors status=${r.status} sectors=${r.sectors.length}`);
        if (r.status !== "success") process.exitCode = 1;
        break;
      }
      const budgeted = maxRequests !== undefined || maxBytes !== undefined;
      const printReport = async (executed: CommandResult) => {
        const reports = executed.reports ?? (executed.report ? [executed.report] : []);
        const phases = [];
        for (const report of reports) phases.push(await syncCompatibility(report, budgeted));
        const results = phases.flatMap(phase => phase.results);
        const compatibility = results.length
          ? {status: summarizeBatchSyncStatus(results.map(r => r.status)), results}
          : phases[0];
        const failed = results.some(result => result.status === "failed");
        const limited = !failed && results.some(result => result.status === "partial") && executed.exitCode === 0;
        const exitCode = failed ? 1 : limited ? 2 : executed.exitCode;
        const status = failed ? "failed" : limited ? "limited" : executed.status;
        console.log(JSON.stringify({ ...executed, compatibility, exitCode, status }, null, 2));
        process.exitCode = exitCode;
      };
      if (resume) {
        await printReport(await executeYahooCommand({ resume }, { maxRequests, maxBytes }));
        break;
      }
      if (!manifest && !all && !symbol && !universe && !market) {
        printHelp("sync");
        process.exitCode = 1;
        break;
      }

      const input: Manifest = manifest ? validateManifest(JSON.parse(readFileSync(manifest, "utf8"))) : {
        symbols: symbol ? [symbol] : undefined,
        regions: market ? market.split(",").map((value) => value.trim()).filter(Boolean) : undefined,
        universe,
      };
      const mode = yahoo ?? (strategy || full || manifest || universe || market ? "all" : undefined);
      const targets = resolveTargets(process.env.YAHOO_STOCK_MCP_SQLITE_PATH, all ? undefined : input.symbols ?? [], mode);
      const stockPlans = new Map<string, Awaited<ReturnType<typeof stockPlan>>>();
      if (targets.length) input.symbols = [...new Set(targets.map(target => target.yahooSymbol))];
      if (all && !targets.length) {
        console.log(JSON.stringify({status: "complete", parts: [], exitCode: 0}));
        break;
      }
      const dbPath = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
      if (!dryRun && dbPath && !existsSync(dbPath)) throw new Error("Yahoo capture requires an initialized database. Run db:init first.");
      for (const target of targets) {
        if (target.mode !== "compact") continue;
        if (discover || streamSeconds) throw new Error("discovery and streaming require Yahoo all mode");
        const plan = await stockPlan(target, full, intraday, true);
        // Explicit budgets only cover Yahoo requests, so skip Investing.
        if (budgeted) delete plan.register;
        stockPlans.set(target.yahooSymbol.toUpperCase(), plan);
      }
      input.strategy = strategy ?? (incremental ? "incremental" : input.strategy ?? "full");
      if (discover !== undefined) input.includeDiscovery = discover;
      if (maxRequests !== undefined) input.maxRequests = maxRequests;
      if (maxBytes !== undefined) input.maxBytes = maxBytes;
      if (streamSeconds !== undefined) input.streamSeconds = streamSeconds;
      const validated = validateManifest(input);
      const executed = await executeYahooCommand(validated, {
        stockPlans, dryRun,
        onCreated: async (id, scope) => {
          const selected = targets.filter(t => scope.symbols?.some(s => s.toUpperCase() === t.yahooSymbol.toUpperCase()));
          await rememberSelection(selected, scope.outputs || validated.maxRequests || validated.maxBytes
            ? undefined : { id, full, intraday });
        },
      });
      if (dryRun) {
        console.log(JSON.stringify(executed, null, 2));
        process.exitCode = executed.exitCode;
      } else await printReport(executed);
      break;

    case "server":
      if (help) {
        printHelp("server");
        return;
      }
      await startMcpServer();
      break;

    default:
      console.error(`unknown command: ${cmd}`);
      console.error(`run "${NAME} --help" to see available commands`);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e instanceof SchemaUpgradeRequired ? e.message : e);
  process.exit(1);
});
