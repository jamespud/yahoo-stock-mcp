import { config } from "../config.js";
import { sqliteDatabase } from "../storage/sqlite.js";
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

async function investingOnly(id: string) {
  const db = await sqliteDatabase();
  const owner = await acquireYahooRun(id);
  try {
    const request = db.prepare("SELECT * FROM yahoo_stock_refresh WHERE run_id=?").get(id);
    if (request.result_json) return JSON.parse(request.result_json);
    // Never let ensureInstrument trigger another Yahoo identity lookup.
    const result = db
      .prepare("SELECT id FROM instruments WHERE symbol=? AND (? IS NULL OR id=?)")
      .get(request.symbol, request.instrument_id, request.instrument_id)
      ? await syncOne(request.symbol, { full: !!request.full_sync, skipYahoo: true })
      : { status: "failed", warnings: ["missing projected instrument"] };
    db.prepare("UPDATE yahoo_stock_refresh SET result_json=? WHERE run_id=?").run(JSON.stringify(result), id);
    return result;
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
  let interrupt!: () => void;
  const stop = new Promise<null>((resolve) => {
    interrupt = () => resolve(null);
    signal?.addEventListener("abort", interrupt, { once: true });
  });
  try {
    const investing = await Promise.race([investingOnly(result.id), stop]);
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
  } finally {
    signal?.removeEventListener("abort", interrupt);
  }
}
