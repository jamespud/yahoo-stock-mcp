import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { RunReport } from "../providers/yahoo-contracts.js";
import { sqliteDatabase, withSqliteTransaction } from "../storage/sqlite.js";
import { getYahooRun, acquireYahooRun, hasRetryableYahooFailure, releaseYahooRun } from "../storage/yahoo-full.js";
import { summarizeBatchSyncStatus, type IntradayInterval, type BatchSyncItemResult } from "./sync.service.js";
import { project } from "./yahoo-project.js";
import { syncOne } from "./sync.service.js";

type Mode = "all" | "compact";
interface Target {
  id: number | null;
  symbol: string;
  yahooSymbol: string;
  mode: Mode;
}

// Never bootstrap a DB for a plan. A closed WAL database needs no new -wal/-shm
// files, but an active writer's WAL must remain visible to readers.
export function resolveTargets(path: string | undefined, symbols: string[] | undefined, mode?: Mode): Target[] {
  if (symbols?.length === 0) return [];
  if (!path || !statSync(path, { throwIfNoEntry: false })?.size) {
    if (!symbols) throw new Error("--all requires an existing SQLite database");
    return symbols.map(symbol => ({ id: null, symbol, yahooSymbol: symbol, mode: mode ?? "compact" }));
  }
  const file = existsSync(path + "-wal") ? path : pathToFileURL(path).href + "?immutable=1";
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const selection = mode ? undefined : db.prepare("SELECT mode FROM yahoo_sync_modes WHERE symbol=?");
    const columns = "SELECT id, symbol, COALESCE(NULLIF(yahoo_symbol,''), symbol) AS yahooSymbol FROM instruments";
    const lookup = db.prepare(columns + " WHERE symbol=? OR yahoo_symbol=? ORDER BY symbol=? DESC, id LIMIT 1");
    const rows = symbols
      ? symbols.map(s => lookup.get(s, s, s) ?? { id: null, symbol: s, yahooSymbol: s })
      : db.prepare(columns + " ORDER BY id").all();
    return rows.map(row => ({
      id: row.id == null ? null : Number(row.id),
      symbol: String(row.symbol),
      yahooSymbol: String(row.yahooSymbol),
      mode: mode ?? (selection?.get(row.symbol)?.mode === "all" ? "all" : "compact"),
    }));
  } finally {
    db.close();
  }
}

export async function rememberSelection(
  targets: Target[],
  run?: { id: string; full: boolean; intraday?: IntradayInterval }
) {
  if (!targets.length) return;
  const db = await sqliteDatabase();
  withSqliteTransaction(db, () => {
    const select = db.prepare(`INSERT INTO yahoo_sync_modes(symbol, mode) VALUES (?, ?)
      ON CONFLICT(symbol) DO UPDATE SET mode=excluded.mode`);
    const schedule = db.prepare(`INSERT INTO yahoo_compat_sync(run_id, instrument_id, symbol, full_sync, intraday)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(run_id, instrument_id) DO NOTHING`);
    for (const target of targets) {
      select.run(target.symbol, target.mode);
      if (run && target.id !== null) {
        schedule.run(run.id, target.id, target.symbol, Number(run.full), run.intraday ?? null);
      }
    }
  });
}

// A legacy sync cannot charge its requests to the Yahoo transport. Never start
// it under an explicit limit, even if the archive finished below that limit.
export async function syncCompatibility(report: RunReport, explicitBudget: boolean) {
  const run = await getYahooRun(report.runId);
  const results: SyncResult[] = [];
  if (explicitBudget || run.maxRequests != null || run.maxBytes != null) {
    return { status: "skipped", reason: "budget", results };
  }
  if (report.status === "paused") return { status: "skipped", reason: "paused", results };

  // The same run owner protects archive and compatibility phases. An abandoned
  // running projection is resumable only after acquiring exclusive ownership.
  const owner = await acquireYahooRun(run.id);
  try {
    const db = await sqliteDatabase();
    if (hasRetryableYahooFailure(db, run.id)) {
      return { status: "skipped", reason: "retryable-acquisition", results };
    }
    return await projectRegistered(report, results, run.manifest.symbols ?? []);
  } finally {
    await releaseYahooRun(run.id, owner);
  }
}

type SyncResult = BatchSyncItemResult & { projection?: Awaited<ReturnType<typeof project>> };

async function projectRegistered({ runId, captures }: RunReport, results: SyncResult[], symbols: string[]) {
  const db = await sqliteDatabase();
  const rows = db.prepare(`SELECT instrument_id, symbol, full_sync, intraday FROM yahoo_compat_sync
    WHERE run_id=? ORDER BY instrument_id`).all(runId);
  if (!rows.length) return { status: "skipped", reason: "no-registered-targets", results };

  // Claim each symbol separately, without holding a write lock over network I/O.
  // A failed local write can be retried against unchanged captures. A failed
  // provider with an already complete projection must stay terminal.
  const claim = db.prepare(`UPDATE yahoo_compat_sync SET status='running'
    WHERE run_id=? AND instrument_id=? AND (status IN ('pending','running')
      OR (status='failed' AND json_extract(projection_json,'$.status')='failed'
          AND COALESCE(json_extract(projection_json,'$.inputCaptures'),0) <= ?))
    RETURNING json_extract(projection_json,'$.inputCaptures') AS input_captures`);
  const finish = db.prepare("UPDATE yahoo_compat_sync SET status=?,projection_json=? WHERE run_id=? AND instrument_id=?");
  const current = db.prepare("SELECT status,projection_json FROM yahoo_compat_sync WHERE run_id=? AND instrument_id=?");
  const registered = db.prepare("SELECT symbol, COALESCE(NULLIF(yahoo_symbol,''), symbol) AS yahoo_symbol FROM instruments WHERE id=? AND symbol=?");
  for (const row of rows) {
    const id = row.instrument_id;
    const claimed = claim.get(runId, id, captures);
    if (claimed) {
      let status: BatchSyncItemResult["status"] = "failed";
      let projection: SyncResult["projection"];
      const instrument = registered.get(id, row.symbol) as any;
      if (instrument) {
        try {
          const yahooSymbol = String(instrument.yahoo_symbol).toUpperCase();
          // Pre-normalization runs retain their exact, case-sensitive archive keys.
          const archived = symbols.find(symbol => symbol.toUpperCase() === yahooSymbol) ?? yahooSymbol;
          projection = await project(db, runId, `symbol:${archived}`, Number(id), true);
          if (projection.status === "failed") {
            status = "failed";
          } else if (claimed.input_captures === captures) {
            // Only repair the local projection. Fresh acquisition (including
            // recovery from zero captures) still runs the independent sync.
            status = projection.status === "complete" ? "success" : "partial";
          } else {
            const investing = await syncOne(row.symbol, { full: false, skipYahoo: true });
            status = projection.status !== "complete" && investing.status === "success" ? "partial" : investing.status;
          }
        } catch (error) {
          console.error(`[${row.symbol}] compatibility projection failed`, error);
        }
      }
      const stored = projection?.status === "failed" ? { ...projection, inputCaptures: captures } : projection;
      finish.run(status, stored ? JSON.stringify(stored) : null, runId, id);
    }
    const { status, projection_json } = current.get(runId, id);
    const { inputCaptures, ...projection } = JSON.parse(projection_json ?? "{}");
    results.push({ symbol: row.symbol, status, ...(projection_json ? { projection } : {}) });
  }
  return { status: summarizeBatchSyncStatus(results.map(r => r.status)), results };
}
