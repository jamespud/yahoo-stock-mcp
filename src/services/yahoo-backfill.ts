import { seriesTasks } from "../providers/yahoo-catalog.js";
import type { Capture, Manifest, YahooTask } from "../providers/yahoo-contracts.js";
import { recordVersion } from "./yahoo-quality.js";
import {
  observationKey,
  readObservations,
  seriesIdentity,
  type YahooObservation,
} from "../providers/yahoo-observations.js";

export interface SeriesPage {
  symbol: string;
  keys: string[];
  missing: string[];
  observations: YahooObservation[];
  history: boolean;
  end: number;
  hasError: boolean;
  invalid: Set<string>;
}

export function readSeriesPage(task: YahooTask, capture: Capture): SeriesPage {
  const symbol = task.scopeKey.slice(7).toUpperCase();
  const keys = String(task.request.query?.type ?? "")
    .split(",")
    .filter(Boolean);
  let results: unknown[] = [];
  let hasError = true;
  if (capture.status === 200) {
    try {
      const body = JSON.parse(capture.bodyText);
      if (!body.timeseries?.error && Array.isArray(body.timeseries?.result)) {
        results = body.timeseries.result;
        hasError = false;
      }
    } catch {
      /* Invalid responses must not promote a key. */
    }
  }
  const end = Number(task.request.query?.period2);
  const history = task.variant.startsWith("history:");
  const missing = keys.filter((k) => !results.some((row) => seriesIdentity(row, symbol, k)));
  const invalid = new Set<string>();
  const start = Number(task.request.query?.period1 ?? 0);
  const observations = readObservations(symbol, results, keys, invalid).filter((row) => {
    const time = row.timestamp ?? Date.parse(row.date) / 1000;
    // Yahoo may include the exact historical cutoff. That row was already saved.
    if (time < start || (end && time >= end)) {
      if (!history || time !== end) invalid.add(row.key);
      return false;
    }
    return true;
  });
  return { symbol, keys, missing, observations, history, end, hasError, invalid };
}

/** A single omitted key is inconclusive in a batched response. Don't fan out speculative periods. */
export function retryOmissions(task: YahooTask, capture: Capture, page: SeriesPage) {
  if (
    page.keys.length < 2 ||
    ![200, 404, 422].includes(capture.status) ||
    (capture.status === 200 && page.hasError)
  )
    return [];
  const prefix = page.history ? "history:" + task.variant.split(":")[1] + ":probe:" : "probe:";
  return page.missing
    .filter((k) => page.history || !/_([69])M$/.test(k))
    .flatMap((k) => seriesTasks(page.symbol, [k], page.end * 1000, prefix + k, task.taskKey));
}

// Persist a page, account for progress and enqueue only advancing keys in one SQLite transaction.
export function recordSeries(
  db: any,
  runId: string,
  task: YahooTask,
  capture: Capture,
  page: SeriesPage,
  manifest: Manifest,
) {
  const insert = db.prepare(`INSERT OR IGNORE INTO yahoo_observations
    (run_id,capture_id,symbol,series_key,as_of_date,event_time,period,currency,basis,value,identity_key,is_backfill,fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const valued = new Set<string>();
  const earliest = new Map<string, number>();
  const observedAt = Date.parse(capture.fetchedAt);
  for (const r of page.observations) {
    valued.add(r.key);
    if (Number.isFinite(observedAt)) {
      recordVersion(db, {
        entityKey: [r.symbol, capture.path, r.key, r.date, r.period, r.currency, r.basis].join("|"),
        observedAt,
        availableAt: observedAt,
        revision: String(capture.digest ?? capture.id),
        value: String(r.value),
        flags: [],
      });
    }
    const saved = insert.run(
      runId,
      capture.id,
      r.symbol,
      r.key,
      r.date,
      r.timestamp ?? null,
      r.period,
      r.currency,
      r.basis,
      r.value,
      observationKey(r),
      Number(page.history),
      capture.fetchedAt,
    );
    if (saved.changes && r.basis !== "shares" && r.period !== "TTM") {
      // Financial dates are UTC midnights. Leave one second of separation
      // because Yahoo can return the cutoff itself even for a one-row page.
      const cutoff = Date.parse(r.date) - 1000;
      earliest.set(r.key, Math.min(earliest.get(r.key) ?? Infinity, cutoff));
    }
  }
  const previous = db.prepare(`SELECT 1 FROM yahoo_field_capabilities p JOIN yahoo_runs r ON r.id=p.run_id
    WHERE p.symbol=? AND p.series_key=? AND p.status='verified'
    AND r.rowid < (SELECT rowid FROM yahoo_runs WHERE id=?) LIMIT 1`);
  const status = db.prepare(`INSERT INTO yahoo_field_capabilities
    (run_id,symbol,series_key,status,checked_at,http_status) VALUES (?,?,?,?,?,?)
    ON CONFLICT(run_id,symbol,series_key) DO UPDATE SET status=excluded.status,
    checked_at=excluded.checked_at,http_status=excluded.http_status`);
  const boundary = db.prepare(`UPDATE yahoo_field_capabilities SET history_end=?
    WHERE run_id=? AND symbol=? AND series_key=?`);
  for (const k of page.keys) {
    if (page.history) {
      if (!page.hasError && !page.missing.includes(k) && !page.invalid.has(k))
        boundary.run(page.end, runId, page.symbol, k);
      continue;
    }
    let state = valued.has(k)
      ? "verified"
      : [401, 403, 451].includes(capture.status)
        ? "restricted"
        : page.keys.length === 1 && [404, 410, 422].includes(capture.status)
          ? "unsupported"
          : page.keys.length > 1 && [404, 422].includes(capture.status)
            ? "omitted"
            : page.hasError
              ? "failed"
              : page.missing.includes(k)
                ? "omitted"
                : "metadata_only";
    if (state !== "verified" && state !== "restricted" && previous.get(page.symbol, k, runId)) state = "degraded";
    status.run(runId, page.symbol, k, state, capture.fetchedAt, capture.status);
  }
  if (!(manifest.fullHistory ?? manifest.strategy !== "incremental") || !page.end) return [];
  const depth = page.history ? Number(task.variant.split(":")[1]) : 0;
  // A calendar-year cutoff can repeat a whole page before older data is
  // exhausted. Each key advances to its oldest saved date, strictly decreasing.
  const groups = new Map<number, string[]>();
  for (const [key, end] of earliest) {
    if (end <= 0 || end >= page.end * 1000) continue;
    const keys = groups.get(end) ?? [];
    keys.push(key);
    groups.set(end, keys);
  }
  return [...groups].flatMap(([end, keys]) =>
    seriesTasks(page.symbol, keys, end, "history:" + (depth + 1), task.taskKey),
  );
}
