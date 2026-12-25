import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { RunReport } from "../providers/yahoo-contracts.js";
import { sqliteDatabase, withSqliteTransaction } from "../storage/sqlite.js";
import { getYahooRun, acquireYahooRun, hasRetryableYahooFailure, releaseYahooRun } from "../storage/yahoo-full.js";
import { recordStockOutcome, syncInvesting, incrementalBarsStartFromCoverage, summarizeBatchSyncStatus, type IntradayInterval, type BatchSyncItemResult } from "./sync.service.js";
import { project } from "./yahoo-project.js";

type Mode = "all" | "compact";
interface Target {
  id: number | null;
  symbol: string;
  yahooSymbol: string;
  mode: Mode;
  incrementalFrom?: string;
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
    // Use the same read-only snapshot for planning and preview. In particular,
    // opening the normal writer here would change journal mode on dry-run.
    const bars = mode === "all" ? undefined : db.prepare(`SELECT
      MAX(CASE WHEN source='yahoo' THEN trade_date END) AS preferred, MAX(trade_date) AS latest
      FROM daily_bars WHERE instrument_id=?`);
    return rows.map(row => {
      const selected = mode ?? (selection?.get(row.symbol)?.mode === "all" ? "all" : "compact");
      const dates = selected === "compact" && row.id != null ? bars?.get(row.id) : undefined;
      return {
        id: row.id == null ? null : Number(row.id),
        symbol: String(row.symbol),
        yahooSymbol: String(row.yahooSymbol),
        mode: selected,
        ...(dates ? { incrementalFrom: incrementalBarsStartFromCoverage(dates.preferred, dates.latest) } : {}),
      };
    });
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

// Investing is outside the Yahoo request ledger. Skip it under an explicit limit.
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

type ProviderResult = Awaited<ReturnType<typeof syncInvesting>>;
type Aggregate = { success: boolean; errors: number; lastError: string | null };

// The provider receipt survives a rejected local commit. Publish the aggregate
// and completion marker together, without holding a transaction over I/O.
export function commitStockOutcome(
  db: Awaited<ReturnType<typeof sqliteDatabase>>,
  outcome: {
    instrumentId: number;
    full: boolean;
    investing: ProviderResult;
    report: RunReport;
    projection?: { status: string; reasons?: string[] };
    previous?: Aggregate;
    commandOk?: boolean;
  },
  finish: (status: BatchSyncItemResult["status"], aggregate: Aggregate) => void,
) {
  const { instrumentId, full, investing, report, projection, previous, commandOk = true } = outcome;
  const warnings = [...(investing.warnings ?? [])];
  if (report.status !== "success") warnings.push(...(report.issues.length ? report.issues : [`Yahoo: ${report.status}`]));
  if (projection?.status !== "complete") warnings.push(...(projection?.reasons?.length ? projection.reasons : ["incomplete Yahoo projection"]));
  const success = commandOk && report.status === "success" && projection?.status === "complete" && investing.status === "success";
  const aggregate = { success, errors: warnings.length, lastError: warnings.at(-1) ?? null };
  if (previous?.success === success && previous.errors === aggregate.errors && previous.lastError === aggregate.lastError) return;
  withSqliteTransaction(db, () => {
    recordStockOutcome(db, instrumentId, full, success, warnings);
    finish(!success && investing.status === "success" ? "partial" : investing.status, aggregate);
  });
}

async function projectRegistered(report: RunReport, results: SyncResult[], symbols: string[]) {
  const db = await sqliteDatabase();
  const { runId, captures } = report;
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
    RETURNING projection_json`);
  const checkpoint = db.prepare("UPDATE yahoo_compat_sync SET projection_json=? WHERE run_id=? AND instrument_id=?");
  const finish = db.prepare("UPDATE yahoo_compat_sync SET status=?,projection_json=? WHERE run_id=? AND instrument_id=?");
  const current = db.prepare("SELECT status,projection_json FROM yahoo_compat_sync WHERE run_id=? AND instrument_id=?");
  const registered = db.prepare("SELECT symbol, COALESCE(NULLIF(yahoo_symbol,''), symbol) AS yahoo_symbol FROM instruments WHERE id=? AND symbol=?");
  for (const row of rows) {
    const id = row.instrument_id;
    const claimed = claim.get(runId, id, captures);
    if (claimed) {
      const instrument = registered.get(id, row.symbol);
      const prior = JSON.parse(claimed.projection_json ?? "{}");
      let projection: SyncResult["projection"];
      try {
        if (!instrument) throw new Error("missing registered instrument");
        const yahooSymbol = String(instrument.yahoo_symbol).toUpperCase();
        // Pre-normalization runs retain their exact, case-sensitive archive keys.
        const archived = symbols.find(symbol => symbol.toUpperCase() === yahooSymbol) ?? yahooSymbol;
        projection = await project(db, runId, `symbol:${archived}`, Number(id), true);
        if (projection.status === "failed") {
          finish.run("failed", JSON.stringify({ ...projection, inputCaptures: captures, provider: prior.provider }), runId, id);
        } else if (prior.inputCaptures === captures && !prior.provider) {
          // A local-only projection repair must not start independent acquisition.
          finish.run(projection.status === "complete" ? "success" : "partial", JSON.stringify(projection), runId, id);
        } else {
          const investing: ProviderResult = prior.provider ?? await syncInvesting(row.symbol);
          if (!prior.provider) checkpoint.run(JSON.stringify({ provider: investing }), runId, id);
          const stored = JSON.stringify(projection);
          commitStockOutcome(db, { instrumentId: Number(id), full: !!row.full_sync, investing, report, projection },
            status => finish.run(status, stored, runId, id));
        }
      } catch (error) {
        // Keep the claim resumable. A local exception is not a terminal provider result.
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[${row.symbol}] compatibility sync failed`, error);
        results.push({ symbol: row.symbol, status: "failed", error: message, projection });
        continue;
      }
    }
    const { status, projection_json } = current.get(runId, id);
    const { inputCaptures, provider, ...projection } = JSON.parse(projection_json ?? "{}");
    results.push({ symbol: row.symbol, status, ...(projection_json ? { projection } : {}) });
  }
  return { status: summarizeBatchSyncStatus(results.map(r => r.status)), results };
}
