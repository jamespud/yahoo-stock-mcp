import { seriesTasks } from "../providers/yahoo-catalog.js";
import type { Capture, Manifest, YahooTask } from "../providers/yahoo-contracts.js";
import { captureSource, recordVersion, seriesComparison } from "./yahoo-quality.js";
import {
  observationKey,
  readObservations,
  seriesIdentity,
  type YahooObservation,
} from "../providers/yahoo-observations.js";

// Keep the exact numeric token alongside the provider parser's Number.
// JSON.parse reviver context is available on all supported Node versions.
const rawText = Symbol("Yahoo raw number");
export function parseSeriesBody(text: string) {
  return JSON.parse(text, function (this: any, key, value, context?: { source?: string }) {
    if (key === "raw" && typeof value === "number") this[rawText] = context?.source;
    return value;
  });
}

export function seriesValueText(raw: any): string {
  return raw[rawText] ?? String(raw.raw);
}

export function seriesEntityKey(
  symbol: string, path: string, key: string, date: string, period: string,
  currency: string, basis: string, unit?: string
) {
  const identity = [symbol, path, key, date, period, currency.trim().toUpperCase(), basis];
  if (unit) identity.push(unit);
  return identity.join("|");
}

interface SeriesObservation extends YahooObservation {
  valueText?: string;
  unit?: string;
}

function seriesObservations(symbol: string, results: any[], keys: string[], invalid: Set<string>) {
  const observations: SeriesObservation[] = [];
  for (const row of results) {
    if (!Array.isArray(row?.meta?.type)) continue;
    for (const key of row.meta.type) {
      if (!keys.includes(key)) continue;
      if (key === "shares_out" || !Array.isArray(row[key])) {
        observations.push(...readObservations(symbol, [row], [key], invalid));
        continue;
      }
      for (const item of row[key]) {
        const single = { meta: row.meta, [key]: [item] };
        for (const obs of readObservations(symbol, [single], [key], invalid)) {
          observations.push({ ...obs, unit: String(item.unit ?? ""),
            valueText: seriesValueText(item[obs.basis + "Value"]) });
        }
      }
    }
  }
  return observations;
}

export interface SeriesPage {
  symbol: string;
  keys: string[];
  missing: string[];
  observations: SeriesObservation[];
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
      const body = parseSeriesBody(capture.bodyText);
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
  const observations = seriesObservations(symbol, results, keys, invalid).filter((row) => {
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
  const source = captureSource(db, runId, capture.id);
  for (const r of page.observations) {
    valued.add(r.key);
    if (Number.isFinite(observedAt)) {
      let entityKey = seriesEntityKey(r.symbol, capture.path, r.key, r.date, r.period, r.currency, r.basis, r.unit);
      if (r.basis === "shares") entityKey += "|" + r.timestamp + "|" + r.value;
      const valid = !page.hasError && !capture.error && (r.basis === "shares" || !!r.currency);
      recordVersion(db, {
        source, entityKey, observedAt,
        comparison: valid && r.basis !== "shares"
          ? seriesComparison(r.symbol, r.key, r.date, r.period, r.basis, r.currency, r.unit) : undefined,
        availableAt: valid ? observedAt : null,
        value: r.valueText ?? String(r.value),
        flags: valid ? [] : ["unverified"],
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
