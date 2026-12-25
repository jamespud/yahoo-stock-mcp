import { config } from "../config.js";
import { sqliteDatabase, withSqliteTransaction } from "../storage/sqlite.js";
import { acquireYahooRun, releaseYahooRun } from "../storage/yahoo-full.js";
import {
  incrementalBarsStart,
  incrementalBarsStartFromCoverage,
  syncInvesting,
  recordStockOutcome,
  type IntradayInterval,
} from "./sync.service.js";
import { resolveTargets } from "./yahoo-sync-mode.js";
import type { StockPlan } from "./yahoo-full.service.js";
import type { CommandOptions, CommandResult } from "./yahoo-command.js";

export async function stockPlan(
  target: {symbol: string; id: number | null; incrementalFrom?: string},
  full: boolean,
  intraday: IntradayInterval | undefined,
  light: boolean,
): Promise<StockPlan> {
  const from = full ? config.barsStartDate : target.incrementalFrom ?? (target.id
    ? await incrementalBarsStart(target.id) : incrementalBarsStartFromCoverage(null, null));
  return {
    from, intraday, full,
    ...(light ? { compact: { newsCount: config.newsCount } } : {}),
    register: { symbol: target.symbol, id: target.id },
  };
}

export async function refreshStock(
  symbol: string,
  mode: "incremental" | "full",
  intraday?: IntradayInterval,
  options: CommandOptions & { light?: boolean } = {},
) {
  const { execute } = await import("./yahoo-command.js");
  const [target] = resolveTargets(process.env.YAHOO_STOCK_MCP_SQLITE_PATH, [symbol.trim().toUpperCase()], "all");
  const plan = await stockPlan(target, mode === "full", intraday, options.light ?? false);
  return execute(
    { strategy: mode, symbols: [target.yahooSymbol], includeDiscovery: false, outputs: ["standard"],
      datasets: ["quote", "summary", "chart", "financials", "options", "search"] },
    { ...options, stockPlans: new Map([[target.yahooSymbol.toUpperCase(), plan]]) },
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
    const instrument = db
      .prepare("SELECT id FROM instruments WHERE symbol=? AND (? IS NULL OR id=?)")
      .get(request.symbol, request.instrument_id, request.instrument_id);
    if (!instrument) return { status: "failed", warnings: ["missing projected instrument"] };

    // A cached provider result can outlive a failed acquisition. Re-evaluate
    // the aggregate on resume without fetching Investing a second time.
    const { aggregate, ...cached } = JSON.parse(request.result_json ?? "{}");
    const investing = cached.status === "success"
      ? cached
      : await syncInvesting(request.symbol, { signal });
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
        recordStockOutcome(db, instrument.id, !!request.full_sync, success, warnings);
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
