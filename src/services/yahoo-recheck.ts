import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { CATALOG_VERSION, chartWindows } from "../providers/yahoo-catalog.js";
import { makeTask, type RunReport } from "../providers/yahoo-contracts.js";
import { sqliteDatabase, sqlitePath, withSqliteTransaction } from "../storage/sqlite.js";
import { insertYahooRun } from "../storage/yahoo-full.js";
import { resumeYahooFull, validateManifest, type RunYahooOptions } from "./yahoo-full.service.js";
import { closingPrint, regularPeriods } from "./yahoo-intraday.js";
import { loadRecheckCharts, publishRecheckChart } from "./yahoo-project.js";
import type { CommandResult } from "./yahoo-command.js";

type Interval = "1m" | "5m";
const intervals: Interval[] = ["1m", "5m"];
const day = 86400;
type Range = { start: number; end: number };
type Chart = Awaited<ReturnType<typeof loadRecheckCharts>>[number];
type Evidence = {
  t: number;
  bar_interval: Interval;
  status: string;
  eligible: number;
  ohlcv: string;
  exchange: string;
  currency: string;
  observed_ms: number;
  run_id: string;
  capture_id: string;
};
type Plan = {
  symbol: string;
  id: number;
  targets: number[];
  ranges: Range[];
  versions: Record<number, string>;
};
type Options = RunYahooOptions & { dryRun?: boolean };
type Publication = { starts: number[]; availableAt: number };
type WindowState = "resolved" | "disputed" | "insufficient" | "superseded" | "pending";
type Revision = {
  interval: Interval;
  timestampMs: number;
  fields: string[];
  windowStartMs?: number;
  published: boolean;
  reason?: string;
  verdict?: string;
  before: { runId: string; captureId: string; observedAt: number };
  after: { runId: string; captureId: string; observedAt: number };
};
type Calendar = {
  recheck: Plan;
  publication?: Record<string, Publication>;
  recheckResult?: CommandResult;
  changes?: Revision[];
};

function evidence(db: DatabaseSync, id: number, ranges: Range[]) {
  const rows =
    db.prepare(`SELECT unixepoch(ts) AS t,bar_interval,status,eligible,ohlcv,exchange,currency,observed_ms,run_id,capture_id
    FROM yahoo_intraday_evidence WHERE instrument_id=? AND ts>=datetime(?,'unixepoch')
    AND ts<datetime(?,'unixepoch') ORDER BY ts,bar_interval`);
  const minutes = new Map<number, Evidence>(),
    fives = new Map<number, Evidence>();
  for (const { start, end } of ranges) {
    for (const r of rows.all(id, start, end) as Evidence[])
      (r.bar_interval === "1m" ? minutes : fives).set(r.t, r);
  }
  const groups = new Map<number, Evidence[]>();
  const unpaired = new Set(minutes.keys());
  for (const [t, five] of fives) {
    const rows = [five];
    for (let i = 0; i < 5; i++) {
      const minute = minutes.get(t + i * 60);
      if (minute) {
        rows.push(minute);
        unpaired.delete(minute.t);
      }
    }
    groups.set(t, rows);
  }
  // Pin orphan minutes too. Their own timestamps cannot collide with a native
  // start, since the first child of that window would have been paired above.
  for (const t of unpaired) groups.set(t, [minutes.get(t)!]);
  return groups;
}

function version(rows: Evidence[]) {
  // Keep the original fingerprint for runs paused before eligibility was read.
  const pinned = rows.map(({ eligible, ...row }) => row);
  return createHash("sha256").update(JSON.stringify(pinned)).digest("hex");
}

function plan(db: DatabaseSync, input: string, now: number): Plan {
  const instrument = db
    .prepare(
      `SELECT id,coalesce(nullif(yahoo_symbol,''),symbol) AS ticker
    FROM instruments WHERE symbol=? OR yahoo_symbol=? ORDER BY symbol=? DESC LIMIT 1`
    )
    .get(input, input, input);
  if (!instrument) throw new Error("unknown instrument: " + input);
  const id = Number(instrument.id),
    symbol = String(instrument.ticker);
  const targets = db
    .prepare(
      `SELECT unixepoch(ts) AS t FROM yahoo_intraday_evidence
    WHERE instrument_id=? AND bar_interval='5m' AND status='disputed' ORDER BY ts`
    )
    .all(id)
    .map((r) => Number(r.t));
  const windows = chartWindows("1m", now);
  const floor = windows.at(-1)!.start;
  const ranges: Range[] = [];
  // Request whole trading dates containing disputes, capped at Yahoo's 7-day page.
  for (const t of targets) {
    if (t < floor || t + 300 > windows[0].end) continue;
    const start = Math.max(floor, Math.floor(t / day) * day);
    const end = Math.min(windows[0].end, (Math.floor(t / day) + 1) * day);
    const last = ranges.at(-1);
    if (last && start <= last.end && end - last.start <= 7 * day) last.end = end;
    else ranges.push({ start, end });
  }
  const versions = Object.fromEntries([...evidence(db, id, ranges)].map(([t, rows]) => [t, version(rows)]));
  return { id, symbol, targets, ranges, versions };
}

function tasksFor({ ranges, symbol }: Plan) {
  return ranges.flatMap(({ start, end }, i) =>
    intervals.map((interval) =>
      makeTask({
        dataset: "chart",
        scopeKey: "symbol:" + symbol,
        variant: interval + ":regular:w" + (i + 1),
        request: {
          method: "GET",
          host: "query1.finance.yahoo.com",
          path: "/v8/finance/chart/" + encodeURIComponent(symbol),
          query: {
            interval,
            period1: start,
            period2: end,
            includePrePost: "false",
            events: "div,splits,capitalGains",
            includeAdjustedClose: "true",
          },
        },
      })
    )
  );
}

// Each native start must own all five children exclusively. Publishing a
// shared minute would also change the neighboring window without its pair.
function overlappingStarts(db: DatabaseSync, p: Plan) {
  const query = db.prepare(`SELECT unixepoch(ts) AS t FROM yahoo_intraday_evidence
    WHERE instrument_id=? AND bar_interval='5m' AND ts>=datetime(?,'unixepoch')
    AND ts<datetime(?,'unixepoch') ORDER BY ts`);
  const overlap = new Set<number>();
  for (const range of p.ranges) {
    let last = -Infinity;
    for (const row of query.iterate(p.id, range.start - 240, range.end + 240)) {
      const t = Number(row.t);
      if (t - last < 300) {
        overlap.add(last);
        overlap.add(t);
      }
      last = t;
    }
  }
  return overlap;
}

function initial(p: Plan) {
  const states = new Map<number, WindowState>();
  for (const t of p.targets) states.set(t, t in p.versions ? "pending" : "insufficient");
  return states;
}

function summary(
  states: Map<number, WindowState>,
  changes: Revision[] = [],
  discovered: number[] = [],
  reasons = new Map<number, string>()
) {
  const counts = { resolved: 0, disputed: 0, insufficient: 0, superseded: 0, pending: 0 };
  const revisions = { "1m": 0, "5m": 0 };
  const deferredRevisions = { "1m": 0, "5m": 0 };
  for (const state of states.values()) counts[state]++;
  for (const change of changes) (change.published ? revisions : deferredRevisions)[change.interval]++;
  const remaining = [...states].filter(([, state]) => state !== "resolved");
  return {
    targeted: states.size,
    ...counts,
    revisions,
    deferredRevisions,
    addedDisputes: discovered.length,
    newDisputeSample: discovered.slice(0, 20).map((t) => t * 1000),
    remaining: remaining.slice(0, 20).map(([t, state]) => ({
      windowStartMs: t * 1000,
      state,
      ...(state === "insufficient" && { reason: reasons.get(t) ?? "outside-retention" }),
    })),
    remainingTruncated: remaining.length > 20,
    revisionSample: changes.slice(0, 20),
    revisionsTruncated: changes.length > 20,
  };
}

export async function recheckDisputes(symbol: string, options: Options): Promise<CommandResult> {
  const now = (options.now ?? Date.now)();
  if (
    !options.dryRun &&
    (!Number.isSafeInteger(options.maxRequests) || !options.maxRequests || options.maxRequests < 1)
  )
    throw new Error("--recheck-disputes requires --max-requests");
  const path = sqlitePath();
  if (!existsSync(path)) throw new Error("recheck requires an existing database");
  const preview = options.dryRun
    ? new DatabaseSync(existsSync(path + "-wal") ? path : pathToFileURL(path).href + "?immutable=1", {
        readOnly: true,
      })
    : undefined;
  const db: DatabaseSync = preview ?? (await sqliteDatabase());
  const prepare = () => {
    const p = plan(db, symbol, now);
    const tasks = tasksFor(p);
    const recheck = summary(initial(p));
    if (preview || !tasks.length) {
      const limited = !preview && !!p.targets.length;
      return {
        id: "",
        parts: [],
        status: limited ? "limited" : "success",
        exitCode: limited ? 2 : 0,
        recheck,
        dryRun: !!preview,
        minimumRequests: tasks.length,
        intervals,
        ranges: p.ranges,
        maxRequests: options.maxRequests,
        maxBytes: options.maxBytes,
        requestsUsed: 0,
      } satisfies CommandResult;
    }
    const id = randomUUID();
    const manifest = validateManifest({
      symbols: [p.symbol],
      datasets: ["chart"],
      includeDiscovery: false,
      maxRequests: options.maxRequests,
      ...(options.maxBytes != null ? { maxBytes: options.maxBytes } : {}),
    });
    insertYahooRun(db, id, {
      manifest,
      catalogVersion: CATALOG_VERSION,
      calendar: { recheck: p },
      tasks,
      now: new Date(now).toISOString(),
    });
    options.onPlanned?.(id);
    return id;
  };
  try {
    if (preview) db.exec("BEGIN");
    const result = preview ? prepare() : withSqliteTransaction(db, prepare);
    return typeof result === "string" ? resumeRecheck(db, result, options) : result;
  } finally {
    preview?.close();
  }
}

function readCalendar(db: DatabaseSync, id: string): Calendar {
  return JSON.parse(
    String(db.prepare("SELECT calendar_json FROM yahoo_runs WHERE id=?").get(id)?.calendar_json ?? "{}")
  );
}

function indexed(chart: Chart) {
  const { capture, data } = chart;
  const { timestamp, indicators, meta } = data.chart.result[0];
  const quote = indicators.quote[0],
    duration = capture.query.interval === "1m" ? 60 : 300;
  const periods = regularPeriods(meta);
  const values = new Map<number, number[]>(),
    seen = new Set<number>();
  for (const [i, t] of timestamp.entries()) {
    if (seen.has(t)) {
      values.delete(t);
      continue;
    }
    seen.add(t);
    if (
      !meta.currency ||
      t < Number(capture.query.period1) ||
      t + duration > Number(capture.query.period2) ||
      (t + duration) * 1000 > Date.parse(capture.fetchedAt) ||
      closingPrint(periods, t) ||
      !periods.some((p) => p.start <= t && t + duration <= p.end)
    )
      continue;
    const row = [quote.open?.[i], quote.high?.[i], quote.low?.[i], quote.close[i]];
    const volume = quote.volume?.[i];
    if (
      row.every((v) => Number.isFinite(v) && v > 0 && Number.isFinite(Math.fround(v))) &&
      Number.isSafeInteger(volume) &&
      volume >= 0
    )
      values.set(t, [...row, volume]);
  }
  return { chart, values, meta, allow: new Set<number>(), observed: Date.parse(capture.fetchedAt) };
}

type Indexed = ReturnType<typeof indexed>;

function pairForRange(charts: Indexed[], { start, end }: Range, symbol: string) {
  const find = (interval: Interval) =>
    charts.find(
      ({ chart: { capture } }) =>
        capture.scopeKey === "symbol:" + symbol &&
        capture.query.interval === interval &&
        Number(capture.query.period1) === start &&
        Number(capture.query.period2) === end
    );
  return { "1m": find("1m"), "5m": find("5m") };
}

const fields = ["open", "high", "low", "close", "volume"];

type Pair = ReturnType<typeof pairForRange>;

function matches(row: Evidence, input: Indexed) {
  return (
    input.values.has(row.t) &&
    row.status !== "conflict" &&
    row.currency === input.meta.currency &&
    row.exchange === String(input.meta.exchangeName ?? "").toUpperCase()
  );
}

// Compare native revisions independently of permission to publish the pair.
// A sparse window can contain a valid correction to an individual minute.
function revision(runId: string, row: Evidence, input: Indexed, windowStartMs?: number): Revision | undefined {
  if (!row.eligible || input.observed <= row.observed_ms || !matches(row, input)) return;
  const prev = JSON.parse(row.ohlcv);
  const next = input.values.get(row.t)!;
  const diff = fields.filter((_, i) => next[i] !== prev[i]);
  if (!diff.length) return;
  return {
    ...(windowStartMs != null && { windowStartMs }),
    interval: row.bar_interval,
    timestampMs: row.t * 1000,
    fields: diff,
    published: input.allow.has(row.t),
    before: { runId: row.run_id, captureId: row.capture_id, observedAt: row.observed_ms },
    after: { runId, captureId: input.chart.capture.id, observedAt: input.observed },
  };
}

function stagePair(pair: Pair, rows: Evidence[], overlaps: boolean) {
  if (rows[0].bar_interval === "1m") return "missing-native-window";
  if (overlaps) return "overlapping-starts";
  const one = pair["1m"],
    five = pair["5m"];
  if (!one || !five) return "incomplete-chart-pair";
  const input = (row: Evidence) => (row.bar_interval === "1m" ? one : five);
  if (rows.length !== 6 || rows.some((row) => !matches(row, input(row)))) return "missing-or-incompatible-bars";
  if (rows.some((row) => input(row).observed <= row.observed_ms)) return "superseded";
  const volume = rows.slice(1).reduce((sum, row) => sum + one.values.get(row.t)![4], 0);
  if (!Number.isSafeInteger(volume)) return "unsafe-volume";
  for (const row of rows) input(row).allow.add(row.t);
  return "ready";
}

function commitPairs(db: DatabaseSync, report: RunReport, charts: Indexed[], now: number): CommandResult {
  const { runId: id } = report;
  const calendar = readCalendar(db, id);
  if (calendar.recheckResult) return calendar.recheckResult;
  const p = calendar.recheck,
    states = initial(p);
  const changes: Revision[] = [],
    staged = new Set<number>(),
    discovered: number[] = [];
  const current = evidence(db, p.id, p.ranges);
  const overlaps = overlappingStarts(db, p);
  const reasons = new Map<number, string>();
  const publication: Record<string, Publication> = {};
  for (const range of p.ranges) {
    const pair = pairForRange(charts, range, p.symbol);
    const seen = new Set<Evidence>();
    for (const [t, rows] of current) {
      if (t < range.start || t >= range.end) continue;
      const verdict = version(rows) === p.versions[t] ? stagePair(pair, rows, overlaps.has(t)) : "superseded";
      if (verdict === "superseded") {
        if (states.has(t)) states.set(t, verdict);
        continue;
      }
      if (verdict === "ready") staged.add(t);
      else if (states.has(t)) {
        states.set(t, "insufficient");
        reasons.set(t, verdict);
      }

      const windowStartMs = rows[0].bar_interval === "5m" ? t * 1000 : undefined;
      for (const row of rows) {
        const input = pair[row.bar_interval];
        if (!input || seen.has(row)) continue;
        seen.add(row);
        const change = revision(id, row, input, windowStartMs);
        if (change) changes.push(verdict === "ready" ? change : { ...change, reason: verdict });
      }
    }
    // The later response and the commit both bound availability. Never let
    // a historical query see the first response before its companion.
    if (!pair["1m"] || !pair["5m"]) continue;
    const availableAt = Math.max(now, pair["1m"].observed, pair["5m"].observed);
    for (const iv of intervals) {
      const { chart, allow } = pair[iv]!;
      if (!allow.size) continue;
      publishRecheckChart(db, id, p.id, chart, allow);
      publication[chart.capture.id] = { starts: [...allow], availableAt };
    }
  }
  changes.sort((a, b) => a.timestampMs - b.timestampMs || a.interval.localeCompare(b.interval));
  const after = evidence(db, p.id, p.ranges);
  for (const t of staged) {
    const rows = after.get(t)!;
    const status = rows[0].status;
    if (rows.some((r) => r.run_id !== id) || !["consistent", "disputed"].includes(status))
      throw new Error("incomplete paired recheck projection");
    if (states.has(t)) states.set(t, status === "consistent" ? "resolved" : "disputed");
    else if (status === "disputed") discovered.push(t);
  }
  for (const change of changes)
    change.verdict = change.published ? after.get(change.windowStartMs! / 1000)![0].status : "deferred";
  for (const [t, state] of states) if (state === "pending") states.set(t, "superseded");
  const recheck = summary(states, changes, discovered, reasons);
  const limited = report.status !== "success" || recheck.resolved !== states.size || discovered.length > 0;
  const result: CommandResult = {
    ...report,
    id,
    parts: [],
    status: limited ? "limited" : "success",
    exitCode: limited ? 2 : 0,
    recheck,
  };
  db.prepare("UPDATE yahoo_runs SET calendar_json=? WHERE id=?").run(
    JSON.stringify({ ...calendar, publication, changes, recheckResult: result }),
    id
  );
  return result;
}

export async function resumeRecheck(db: DatabaseSync, id: string, options: Options): Promise<CommandResult> {
  const calendar = readCalendar(db, id);
  if (calendar.recheckResult) return calendar.recheckResult;
  if (options.maxRequests === null) throw new Error("a recheck cannot remove the request limit");
  const report = await resumeYahooFull(id, options);
  const failed = report.status === "failed" || (report.tasks.failed ?? 0) > 0;
  if (failed || report.status === "paused" || (report.tasks.pending ?? 0) > 0) {
    return {
      ...report,
      id,
      parts: [],
      recheck: summary(initial(calendar.recheck)),
      status: failed ? "failed" : "paused",
      exitCode: failed ? 1 : 2,
    };
  }
  try {
    const charts = (await loadRecheckCharts(db, id)).map(indexed);
    return withSqliteTransaction(db, () => commitPairs(db, report, charts, (options.now ?? Date.now)()));
  } catch (e) {
    return {
      ...report,
      id,
      parts: [{ id, status: "failed", reasons: [String(e)] }],
      status: "failed",
      exitCode: 1,
      recheck: summary(initial(calendar.recheck)),
    };
  }
}

export async function readRevisions(runId: string, offset: number, limit: number) {
  const db = await sqliteDatabase();
  const { recheck, recheckResult, changes } = readCalendar(db, runId);
  if (!recheck || !recheckResult || !changes) throw new Error("a completed intraday recheck is required");
  // Earlier runs only recorded published revisions.
  const rows = changes.slice(offset, offset + limit).map((row) => ({ ...row, published: row.published ?? true }));
  return {
    runId,
    symbol: recheck.symbol,
    view: "revisions",
    total: changes.length,
    rows,
    nextOffset: offset + rows.length < changes.length ? offset + rows.length : null,
  };
}
