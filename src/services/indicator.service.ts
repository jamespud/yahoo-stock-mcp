import { applyBasis } from "../indicators/basis.js";
import { lastNonNull } from "../indicators/math.js";
import { normalizeParams, parseIndicatorToken, resolveIndicator, suggestNames } from "../indicators/registry.js";
import type { IndicatorBar, IndicatorSpec, Params, Series } from "../indicators/types.js";
import type { MinuteRisk } from "./minute-risk.js";
import { investingBars, getIndicatorBars, getIntradayBars, toNumOrNull } from "./query.service.js";

export interface IndicatorSelection {
  name: string;
  params?: Params;
  outputs?: string[];
}

export interface IndicatorRequest {
  source?: "investing";
  snapshotId?: number;
  symbol: string;
  indicators: Array<string | IndicatorSelection>;
  interval?: "1d" | "1wk" | "1mo";
  intraday?: "1m" | "5m" | "15m" | "30m" | "60m";
  basis?: "adjusted" | "raw";
  from?: string;
  to?: string;
  limit?: number;
}

export interface IndicatorResult {
  source?: "investing";
  snapshotId?: number;
  origin?: string;
  pointInTimeSafe?: false;
  symbol: string;
  interval: string;
  basis: "adjusted" | "raw";
  asOf: string | null;
  params: Record<string, Params>;
  indicators: string[];
  series: Array<Record<string, number | string | null>>;
  latest: Record<string, number | null>;
  warnings: string[];
  minuteRisk?: MinuteRisk;
}

interface Resolved {
  spec: IndicatorSpec;
  params: Params;
  outputs: string[];
}

function unknownIndicatorError(name: string): Error {
  const candidates = suggestNames(name);
  return new Error(`unknown indicator "${name}" (did you mean ${candidates.join(", ")}?)`);
}

function resolveSelection(selection: string | IndicatorSelection): Resolved {
  if (typeof selection === "string") {
    const parsed = parseIndicatorToken(selection);
    const spec = resolveIndicator(parsed.name);
    if (!spec) throw unknownIndicatorError(parsed.name);
    return { spec, params: normalizeParams(spec, parsed.params), outputs: spec.outputs };
  }
  const spec = resolveIndicator(selection.name);
  if (!spec) throw unknownIndicatorError(selection.name);
  const outputs = selection.outputs ?? spec.outputs;
  for (const output of outputs) {
    if (!spec.outputs.includes(output)) {
      throw new Error(`${spec.name} has no output "${output}" (valid: ${spec.outputs.join(", ")})`);
    }
  }
  return { spec, params: normalizeParams(spec, selection.params ?? {}), outputs };
}

/** Intraday bars reuse the get_intraday_bars query, then get normalized into the engine's bar shape. */
async function loadIntradayBars(
  symbol: string,
  barInterval: "1m" | "5m" | "15m" | "30m" | "60m",
  from: string | undefined,
  to: string | undefined,
  limit: number,
  warnings: string[]
) {
  // Include warm-up but do not attribute earlier disputes to these inputs.
  const rows = await getIntradayBars(symbol, barInterval, from, to, limit, "desc", "input");
  if (!rows) return null;
  if (rows.qualityGapCount) {
    warnings.push(`${rows.qualityGapCount} disputed ${barInterval} bars withheld in the requested date range`);
  }
  const { minuteRisk } = rows;
  if (minuteRisk?.affectedCount) {
    const { affectedCount, windowCount } = minuteRisk;
    warnings.push(
      `Calculation used ${affectedCount} 1m bar${affectedCount === 1 ? "" : "s"} from ` +
      `${windowCount} disputed 5m window${windowCount === 1 ? "" : "s"}, counting any warm-up inputs.`
    );
  }
  const bars: IndicatorBar[] = rows.bars.map(r => ({
    date: typeof r.ts === "string" ? r.ts : r.ts.toISOString().slice(0, 19).replace("T", " "),
    open: toNumOrNull(r.open),
    high: toNumOrNull(r.high),
    low: toNumOrNull(r.low),
    close: toNumOrNull(r.close),
    adjClose: null,
    volume: toNumOrNull(r.volume),
    ...(r.disputedWindowStartMs != null && { disputedWindowStartMs: r.disputedWindowStartMs }),
  }));
  return { bars, minuteRisk };
}

/** Main entry point: fetch → basis → compute → tail `limit` points → assemble. */
export async function getIndicators(request: IndicatorRequest): Promise<IndicatorResult> {
  if (request.intraday && request.interval) {
    throw new Error("intraday and interval are mutually exclusive");
  }
  const interval = request.intraday ? "intraday" : request.interval ?? "1d";
  const limit = Math.max(1, Math.min(Math.trunc(request.limit ?? 250), 5000));
  const resolved = request.indicators.map(resolveSelection);
  const maxLookback = Math.max(...resolved.map((r) => r.spec.lookback(r.params)), 0);

  const warnings: string[] = [];
  const needed = limit + maxLookback;
  if (request.snapshotId != null && request.source !== "investing") throw Error("snapshotId requires source investing");
  if (request.source === "investing" && interval !== "1d") throw Error("Investing indicators require 1d");
  const archive = request.source === "investing"
    ? await investingBars(request.symbol, request.from, request.to, needed, request.snapshotId)
    : undefined;
  if (archive) {
    warnings.push("Investing daily history (" + archive.origin + "). Session coverage is not guaranteed.");
    if (archive.rows.some(row => row.volumeRounded)) warnings.push("Investing volume is rounded.");
    if (request.basis !== "raw" && archive.rows.some(row => row.adjClose == null))
      throw Error("Missing Investing adjusted closes. Specify basis raw for unadjusted indicators.");
  }
  const intraday = request.intraday
    ? await loadIntradayBars(request.symbol, request.intraday, request.from, request.to, needed, warnings)
    : undefined;
  const rows = archive ? archive.rows : intraday === undefined
    ? await getIndicatorBars(request.symbol, request.interval ?? "1d", request.from, request.to, needed)
    : intraday?.bars;
  if (!rows) throw new Error(`instrument not found in DB: ${request.symbol} (run sync_stock first)`);

  const basis: "adjusted" | "raw" = request.intraday ? "raw" : request.basis ?? "adjusted";
  const bars: IndicatorBar[] = applyBasis(rows, basis);

  if (bars.length < needed) {
    warnings.push(
      `only ${bars.length} bars available; ${needed} were needed for full warm-up (leading values may be null)`
    );
  }

  const channels: Array<{ key: string; series: Series }> = [];
  const paramsOut: Record<string, Params> = {};
  for (const r of resolved) {
    const computed = r.spec.calculate(bars, r.params);
    paramsOut[r.spec.name] = r.params;
    r.spec.outputs.forEach((output, idx) => {
      if (!r.outputs.includes(output)) return;
      channels.push({ key: `${r.spec.name}.${output}`, series: computed[idx] });
    });
  }

  const tail = Math.min(limit, bars.length);
  const startIdx = bars.length - tail;
  const series = bars.slice(-tail).map((bar, i) => {
    const row: Record<string, number | string | null> = { date: bar.date };
    if (bar.disputedWindowStartMs != null) row.disputedWindowStartMs = bar.disputedWindowStartMs;
    for (const ch of channels) row[ch.key] = ch.series[startIdx + i] ?? null;
    return row;
  });

  const latest: Record<string, number | null> = {};
  // latest describes asOf, including gaps such as a missing final volume.
  for (const ch of channels) latest[ch.key] = ch.series[bars.length - 1] ?? null;

  if (channels.every((ch) => lastNonNull(ch.series) === null)) {
    warnings.push("no indicator value could be computed from the available bars");
  }

  return {
    ...(archive && { source: "investing" as const, snapshotId: archive.cutoff, origin: archive.origin, pointInTimeSafe: false as const }),
    symbol: request.symbol.toUpperCase(),
    interval,
    basis,
    asOf: series.length ? (series[series.length - 1].date as string) : null,
    params: paramsOut,
    indicators: resolved.map((r) => r.spec.name),
    series,
    latest,
    warnings,
    ...(intraday?.minuteRisk && { minuteRisk: intraday.minuteRisk }),
  };
}
