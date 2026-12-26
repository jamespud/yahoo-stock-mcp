import type { SqliteConnection } from "../storage/database.js";
import type { StatementSync } from "node:sqlite";
import type { Capture } from "../providers/yahoo-contracts.js";

type Db = SqliteConnection["db"];
type Period = { start: number; end: number };
type NativeBar = {
  ts: string; observed_ms: number; currency: string; exchange: string; eligible: number;
  ohlcv: string; status: string; checked_ms: number; differences: string | null;
};

export function regularPeriods(meta: any): Period[] {
  const groups = meta.tradingPeriods?.regular ?? meta.tradingPeriods;
  return [meta.currentTradingPeriod?.regular, ...(Array.isArray(groups) ? groups.flat() : [])]
    .filter(p => Number.isSafeInteger(p?.start) && Number.isSafeInteger(p.end) && p.start < p.end);
}

export function closingPrint(periods: Period[], time: number) {
  return periods.some(p => p.end === time) && !periods.some(p => p.start <= time && time < p.end);
}

// A later capture in the same scope may resolve a gap before the command returns.
export class IntradayGaps {
  private readonly issues = new Map<string, string>();

  update(symbol: string, interval: string, ts: string, reason?: string) {
    const key = symbol + " " + interval + " " + ts;
    if (reason) this.issues.set(key, reason);
    else this.issues.delete(key);
  }

  report() {
    if (!this.issues.size) return [];
    const sample = Array.from(this.issues).slice(0, 5).map(([k, v]) => k + " " + v);
    return [`withheld ${this.issues.size} Yahoo intraday bars (${sample.join(", ")})`];
  }
}

const fields = ["open", "high", "low", "close", "volume"];
function compare(five: NativeBar, minutes: NativeBar[]) {
  if (!five.eligible || minutes.length !== 5 || minutes.some(m =>
    !m.eligible || m.status === "conflict" || m.exchange !== five.exchange || m.currency !== five.currency)) return null;
  const rows: number[][] = minutes.map(m => JSON.parse(m.ohlcv));
  const aggregate = [rows[0][0], Math.max(...rows.map(r => r[1])), Math.min(...rows.map(r => r[2])),
    rows[4][3], rows.reduce((total, row) => total + row[4], 0)];
  if (!Number.isSafeInteger(aggregate[4])) return null;
  const native: number[] = JSON.parse(five.ohlcv);
  // Compare at Yahoo chart float precision. Volume is an exact integer.
  const differences = fields.filter((_, i) => i === 4 ? native[i] !== aggregate[i]
    : Math.fround(native[i]) !== Math.fround(aggregate[i]));
  return { differences, checked: Math.max(five.observed_ms, ...minutes.map(m => m.observed_ms)) };
}

// Run inside the projection transaction. The ordinary price table, indicators
// and local Quant only see native bars that survive this check.
export function intradayCheck(
  db: Db, runId: string, capture: Capture, result: any, periods: Period[], gaps: IntradayGaps
) {
  const { interval } = capture.query;
  const observed = Date.parse(capture.fetchedAt);
  const duration = interval === "1m" ? 60 : 300;
  const currency = typeof result.meta.currency === "string" ? result.meta.currency : "";
  const exchange = String(result.meta.exchangeName ?? "").toUpperCase();
  const seen = new Set<number>(), duplicates = new Set<number>();
  for (const t of result.timestamp) {
    if (seen.has(t)) duplicates.add(t);
    seen.add(t);
  }
  const stage = db.prepare(`INSERT INTO yahoo_intraday_evidence
    (instrument_id,bar_interval,ts,run_id,capture_id,observed_ms,currency,exchange,eligible,ohlcv,status,checked_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,'unconfirmed',?)
    ON CONFLICT(instrument_id,bar_interval,ts) DO UPDATE SET
      run_id=excluded.run_id,capture_id=excluded.capture_id,observed_ms=excluded.observed_ms,
      currency=excluded.currency,exchange=excluded.exchange,eligible=excluded.eligible,ohlcv=excluded.ohlcv,
      status=CASE WHEN excluded.observed_ms=observed_ms THEN 'conflict' ELSE 'unconfirmed' END,
      checked_ms=excluded.checked_ms,differences=NULL
    WHERE excluded.observed_ms>observed_ms OR (excluded.observed_ms=observed_ms AND
      (ohlcv<>excluded.ohlcv OR currency<>excluded.currency OR exchange<>excluded.exchange OR eligible<>excluded.eligible))`);
  const withdraw = db.prepare(`DELETE FROM intraday_bars WHERE instrument_id=? AND bar_interval=? AND ts=?
    AND source='yahoo' AND yahoo_observed_at_ms<=?`);
  const touched = new Set<string>();
  let first = "", last = "";
  return {
    record(id: number, ts: string, time: number, ohlcv: (number | null)[]) {
      const end = time + duration;
      const eligible = currency && !duplicates.has(time) && end <= Number(capture.query.period2) &&
        end * 1000 <= observed && periods.some(p => p.start <= time && end <= p.end) &&
        ohlcv.every((v, i) => v != null && (i === 4 || (v > 0 && v <= 3.4028234663852886e38)));
      stage.run(id, interval, ts, runId, capture.id, observed, currency, exchange, Number(!!eligible),
        JSON.stringify(ohlcv), observed);
      touched.add(ts);
      if (!first || ts < first) first = ts;
      if (ts > last) last = ts;
    },
    finish(id: number, publish: StatementSync) {
      if (!touched.size) return;
      const symbol = result.meta.symbol;
      let latest: number | undefined;
      const minutes = db.prepare(`SELECT * FROM yahoo_intraday_evidence WHERE instrument_id=? AND bar_interval='1m'
        AND ts>=datetime(?,'-4 minutes') AND ts<=datetime(?,'+4 minutes') ORDER BY ts`).all(id, first, last);
      const byTime = new Map(minutes.map(m => [m.ts, m]));
      for (const m of minutes) {
        if (interval === "1m" && touched.has(String(m.ts))) {
          if (m.status === "conflict") withdraw.run(id, "1m", m.ts, m.observed_ms);
          gaps.update(symbol, "1m", String(m.ts), m.status === "conflict" ? "conflict" : undefined);
        }
      }
      const fives = db.prepare(`SELECT * FROM yahoo_intraday_evidence WHERE instrument_id=? AND bar_interval='5m'
        AND ts>=datetime(?,'-4 minutes') AND ts<=? ORDER BY ts`).all(id, first, last);
      const save = db.prepare(`UPDATE yahoo_intraday_evidence SET status=?,checked_ms=?,differences=?
        WHERE instrument_id=? AND bar_interval='5m' AND ts=?`);
      for (const row of fives) {
        const five = row as NativeBar;
        const start = Date.parse(five.ts.replace(" ", "T") + "Z");
        const keys = Array.from({ length: 5 }, (_, i) =>
          new Date(start + i * 60_000).toISOString().slice(0, 19).replace("T", " "));
        if (interval === "5m" ? !touched.has(five.ts) : !keys.some(k => touched.has(k))) continue;
        const children = keys.map(k => byTime.get(k)).filter(Boolean) as NativeBar[];
        const check = five.status === "conflict" ? null : compare(five, children);
        const status = five.status === "conflict" ? "conflict" : !check ? "unconfirmed"
          : check.differences.length ? "disputed" : "consistent";
        const checked = check?.checked ?? five.observed_ms;
        const differences = check?.differences.join(",") || null;
        if (status !== five.status || checked !== five.checked_ms || differences !== five.differences)
          save.run(status, checked, differences, id, five.ts);
        if (status === "disputed" || status === "conflict") {
          withdraw.run(id, "5m", five.ts, five.observed_ms);
          gaps.update(symbol, "5m", five.ts, differences ?? status);
          continue;
        }
        gaps.update(symbol, "5m", five.ts);
        // Publish the native candidate, never a derived OHLCV. A corrected
        // minute can release a withheld bar even without another 5m request.
        if (interval === "5m" || five.status === "disputed") {
          const [open, high, low, close, volume] = JSON.parse(five.ohlcv);
          const prices = [open, high, low, close].map(v => v == null ? null : String(v));
          const saved = publish.run(id, five.ts, "5m", ...prices, volume, five.observed_ms);
          if (interval === "5m" && saved.changes && five.observed_ms === observed) latest = start / 1000;
        }
      }
      return latest;
    },
  };
}
