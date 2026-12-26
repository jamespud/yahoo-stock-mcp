import type { SqliteConnection } from "../storage/database.js";
import { parseUtcTimestamp } from "../storage/values.js";

interface DisputedWindow {
  market: string;
  symbol: string;
  windowStartMs: number;
  differenceFields: string[];
  qualityEffectiveAt: number;
  runId: string;
  captureId: string;
}

export interface MinuteRisk {
  affectedCount: number;
  windowCount: number;
  excludedCount: number;
  windows: DisputedWindow[];
  truncated: boolean;
}

// Chart venues take precedence over locale, as in warehouse/partitions.py.
const venues: Record<string, string> = {
  NMS: "US", NYQ: "US", NGM: "US", NCM: "US", ASE: "US", PCX: "US",
  NASDAQ: "US", NYSE: "US", XNAS: "US", XNYS: "US", HKG: "HK", XHKG: "HK",
  JPX: "JP", TYO: "JP", XTKS: "JP", LSE: "UK", XLON: "UK", TOR: "CA", XTSE: "CA",
  ASX: "AU", XASX: "AU", GER: "DE", XFRA: "DE", KSC: "KR", XKRX: "KR", SHH: "CN", XSHG: "CN",
};
const suffixes: Record<string, string> = { ".HK": "HK", ".T": "JP", ".L": "UK", ".TO": "CA", ".AX": "AU" };
const currencies: Record<string, string> = {
  USD: "US", HKD: "HK", JPY: "JP", GBP: "UK", EUR: "DE", CAD: "CA", AUD: "AU", CNY: "CN", RMB: "CN", KRW: "KR",
};

function chartMarket(symbol: string, currency: string, region: string | null) {
  return region?.trim().toUpperCase() || suffixes[symbol.slice(symbol.lastIndexOf("."))]
    || currencies[currency.toUpperCase()] || "US";
}

type Minute = { ts: string; disputedWindowStartMs?: number };

/** Called inside the same read snapshot as the ascending page of raw SQLite bars. */
export function markDisputedMinutes(
  db: SqliteConnection["db"], id: number, symbol: string, bars: Minute[], from?: string, to?: string
): MinuteRisk {
  const risk: MinuteRisk = { affectedCount: 0, windowCount: 0, excludedCount: 0, windows: [], truncated: false };
  if (!bars.length) return risk;
  const page = new Map(bars.map(bar => [bar.ts, bar]));
  // 0034 already compared the native OHLCV. Drive five indexed lookups from
  // each disputed start, including windows that straddle the lower bound.
  // Only clip the published bars, never the evidence needed for the check.
  const windows = db.prepare(`
    WITH offsets(n) AS (VALUES (0),(1),(2),(3),(4))
    SELECT f.ts, f.exchange, f.currency, f.checked_ms, f.differences, f.run_id, f.capture_id,
           coalesce(json_extract(c.query_json,'$.region'),json_extract(c.query_json,'$.market')) AS region,
           json_group_array(coalesce(json_extract(mc.query_json,'$.region'),
                                     json_extract(mc.query_json,'$.market'))) AS minuteRegions,
           group_concat(b.ts) AS minutes
    FROM yahoo_intraday_evidence f
    CROSS JOIN yahoo_captures c ON c.run_id=f.run_id AND c.id=f.capture_id
      AND c.scope_key=$scope COLLATE NOCASE
    CROSS JOIN offsets
    CROSS JOIN yahoo_intraday_evidence m ON m.instrument_id=f.instrument_id AND m.bar_interval='1m'
      AND m.ts=datetime(f.ts,'+' || offsets.n || ' minutes')
      AND m.status<>'conflict' AND m.eligible=1 AND m.exchange=f.exchange AND m.currency=f.currency
    CROSS JOIN yahoo_captures mc ON mc.run_id=m.run_id AND mc.id=m.capture_id
      AND mc.scope_key=$scope COLLATE NOCASE
    LEFT JOIN intraday_bars b ON b.instrument_id=m.instrument_id AND b.bar_interval=m.bar_interval
      AND b.ts=m.ts AND b.source='yahoo' AND b.yahoo_observed_at_ms=m.observed_ms
      AND b.ts BETWEEN $from AND $to
    WHERE f.instrument_id=$id AND f.bar_interval='5m' AND f.status='disputed' AND f.eligible=1
      AND f.ts BETWEEN datetime($from,'-4 minutes') AND $to
    GROUP BY f.ts
    HAVING count(*)=5 AND count(b.ts)>0 AND max(f.observed_ms,max(m.observed_ms))=f.checked_ms
    ORDER BY f.ts`);
  // Native starts may overlap. Keep only the active five-minute span for
  // deduplication, and use the earliest matching start as the row marker.
  const seen = new Set<string>();
  for (const row of windows.iterate({
    $id: id, $scope: "symbol:" + symbol,
    $from: from ?? "0001-01-01 00:00:00", $to: to ?? "9999-12-31 23:59:59",
  })) {
    const venue = venues[String(row.exchange)];
    const currency = String(row.currency);
    const market = venue || chartMarket(symbol, currency, row.region as string | null);
    if (!venue && JSON.parse(String(row.minuteRegions)).some(
      (region: string | null) => chartMarket(symbol, currency, region) !== market
    )) continue;
    const ts = String(row.ts);
    const windowStartMs = parseUtcTimestamp(ts).getTime();
    for (const stamp of seen) if (stamp < ts) seen.delete(stamp);
    for (const stamp of String(row.minutes).split(",")) {
      if (seen.has(stamp)) continue;
      seen.add(stamp);
      risk.affectedCount++;
      const bar = page.get(stamp);
      if (bar) bar.disputedWindowStartMs = windowStartMs;
    }
    risk.windowCount++;
    if (risk.windows.length < 20) {
      risk.windows.push({
        market, symbol, windowStartMs, differenceFields: String(row.differences).split(","),
        qualityEffectiveAt: Number(row.checked_ms), runId: String(row.run_id), captureId: String(row.capture_id),
      });
    }
  }
  risk.truncated = risk.windowCount > risk.windows.length;
  return risk;
}
