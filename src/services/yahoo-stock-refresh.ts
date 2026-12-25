import { config } from "../config.js";
import { sqliteDatabase, withSqliteTransaction } from "../storage/sqlite.js";
import { acquireYahooRun, releaseYahooRun } from "../storage/yahoo-full.js";
import {
  incrementalBarsStart,
  incrementalBarsStartFromCoverage,
  syncOne,
  type IntradayInterval,
} from "./sync.service.js";
import { resolveTargets } from "./yahoo-sync-mode.js";
import type { CommandOptions, CommandResult } from "./yahoo-command.js";

export async function refreshStock(
  symbol: string,
  mode: "incremental" | "full",
  intraday?: IntradayInterval,
  options: CommandOptions = {},
) {
  const { execute } = await import("./yahoo-command.js");
  const db = await sqliteDatabase();
  const [target] = resolveTargets(process.env.YAHOO_STOCK_MCP_SQLITE_PATH, [symbol.trim().toUpperCase()], "compact");
  const from =
    mode === "full"
      ? config.barsStartDate
      : target.id
        ? await incrementalBarsStart(target.id)
        : incrementalBarsStartFromCoverage(null, null);
  return execute(
    {
      strategy: mode,
      symbols: [target.yahooSymbol],
      includeDiscovery: false,
      datasets: ["quote", "summary", "chart", "financials", "options", "search"],
      outputs: ["standard"],
    },
    {
      ...options,
      stockChart: { from, intraday },
      onPlanned(id) {
        db.prepare(
          "INSERT INTO yahoo_stock_refresh(run_id,symbol,full_sync,intraday,instrument_id) VALUES(?,?,?,?,?)",
        ).run(id, target.symbol, Number(mode === "full"), intraday ?? null, target.id);
      },
    },
  );
}

async function finishProviders(command: CommandResult, signal?: AbortSignal) {
  const { id, report } = command;
  if (!report || signal?.aborted) return null;
  const db = await sqliteDatabase();
  const owner = await acquireYahooRun(id);
  try {
    if (signal?.aborted) return null;
    const request = db.prepare("SELECT * FROM yahoo_stock_refresh WHERE run_id=?").get(id);
    // Never let ensureInstrument trigger another Yahoo identity lookup.
    const instrument = db
      .prepare("SELECT id FROM instruments WHERE symbol=? AND (? IS NULL OR id=?)")
      .get(request.symbol, request.instrument_id, request.instrument_id);
    if (!instrument) return { status: "failed", warnings: ["missing projected instrument"] };

    // A cached provider result can outlive a failed acquisition. Re-evaluate
    // the aggregate on resume without fetching Investing a second time.
    const { aggregate, ...cached } = JSON.parse(request.result_json ?? "{}");
    const investing = cached.status === "success"
      ? cached
      : await syncOne(request.symbol, { full: false, skipYahoo: true, deferSyncState: true, signal });
    if (signal?.aborted) return null;
    const projection = command.parts.find(part => part.id === `project:${id}`);
    const warnings: string[] = [...(investing.warnings ?? [])];
    if (report.status !== "success") warnings.push(...(report.issues.length ? report.issues : [`Yahoo: ${report.status}`]));
    if (projection?.status !== "complete") {
      warnings.push(...(projection?.reasons?.length ? projection.reasons : ["incomplete Yahoo projection"]));
    }
    const success = command.exitCode === 0 && report.status === "success" &&
      projection?.status === "complete" && investing.status === "success";
    const next = { success, errors: warnings.length, lastError: warnings.at(-1) ?? null };
    if (investing !== cached || !aggregate || aggregate.success !== success ||
        aggregate.errors !== next.errors || aggregate.lastError !== next.lastError) {
      withSqliteTransaction(db, () => {
        // Projection has already written any valid quote/bar cursors.
        const fullSuccess = Number(request.full_sync && success);
        db.prepare(`INSERT INTO sync_state
          (instrument_id,full_synced,last_full_sync_at,last_incremental_at,error_count,last_error)
          VALUES (?, ?, CASE WHEN ? THEN CURRENT_TIMESTAMP END, CASE WHEN ? THEN CURRENT_TIMESTAMP END, ?, ?)
          ON CONFLICT(instrument_id) DO UPDATE SET
            full_synced=MAX(sync_state.full_synced,excluded.full_synced),
            last_full_sync_at=COALESCE(excluded.last_full_sync_at,sync_state.last_full_sync_at),
            last_incremental_at=COALESCE(excluded.last_incremental_at,sync_state.last_incremental_at),
            error_count=excluded.error_count, last_error=excluded.last_error`)
          .run(instrument.id, fullSuccess, fullSuccess, Number(!request.full_sync), next.errors, next.lastError);
        db.prepare("UPDATE yahoo_stock_refresh SET instrument_id=?,result_json=? WHERE run_id=?")
          .run(instrument.id, JSON.stringify({ ...investing, aggregate: next }), id);
      });
    }
    return investing;
  } finally {
    await releaseYahooRun(id, owner);
  }
}

export async function finishStock(result: CommandResult, signal?: AbortSignal) {
  if (!result.report) return result;
  const db = await sqliteDatabase();
  const request = db.prepare("SELECT * FROM yahoo_stock_refresh WHERE run_id=?").get(result.id);
  if (!request) return result;
  result.mode = request.full_sync ? "full" : "incremental";
  const pause = () => {
    result.status = "paused";
    result.resumeId = result.id;
    result.exitCode = 2;
    result.parts.push({ id: "investing", status: "paused", reasons: ["resume stock refresh with sync_yahoo"] });
    return result;
  };
  if (result.report.status === "paused" || signal?.aborted) return pause();
  let investing;
  try {
    investing = await finishProviders(result, signal);
  } catch (error) {
    if (signal?.aborted && error === signal.reason) return pause();
    throw error;
  }
  if (!investing) return pause();
  result.investing = investing;
  result.parts.push({ id: "investing", status: investing.status, required: true, reasons: investing.warnings });
  if (investing.status !== "success" && result.exitCode === 0) {
    result.status = "partial";
    result.exitCode = 2;
  }
  if (result.exitCode !== 1) {
    result.synced = request.symbol;
    result.syncedIntraday = request.intraday;
  }
  return result;
}
