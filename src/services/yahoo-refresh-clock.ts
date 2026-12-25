import { createHash } from "node:crypto";
import type { Manifest } from "../providers/yahoo-contracts.js";
import { taskLayer, buildCatalogTasks } from "../providers/yahoo-catalog.js";
import type { SqliteConnection } from "../storage/database.js";

type DB = SqliteConnection["db"];
const day = 86_400_000;
const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");

// Yahoo's offsets carry the exchange timezone for that session. A wall clock
// without an offset, or a different market, cannot establish a close.
export function marketSessions(market: string, data: any) {
  const sessions: { market: string; opens: number; closes: number }[] = [];
  const groups = data?.finance?.marketTimes ?? data?.finance?.result;
  if (!Array.isArray(groups)) return sessions;
  const timestamp = (value: unknown) =>
    typeof value === "string" && /(?:Z|[+-]\d\d:?\d\d)$/i.test(value) ? Date.parse(value) : NaN;
  for (const group of groups) {
    const rows = Array.isArray(group?.marketTime) ? group.marketTime : [group];
    for (const row of rows) {
      if (String(row?.id ?? group?.id ?? "").toUpperCase() !== market || row?.isHoliday === true) continue;
      const opens = timestamp(row.open),
        closes = timestamp(row.close);
      if (opens < closes && closes - opens <= day) sessions.push({ market, opens, closes });
    }
  }

  return sessions;
}
export function recordSessions(db: DB, sessions: ReturnType<typeof marketSessions>, observed: number) {
  const save = db.prepare(`INSERT INTO yahoo_market_sessions VALUES(?,?,?,?,?)
 ON CONFLICT(market,opens) DO UPDATE SET closes=excluded.closes,observed_at=excluded.observed_at,version=excluded.version
 WHERE excluded.observed_at>=observed_at`);
  for (const { market, opens, closes } of sessions)
    save.run(market, opens, closes, observed, hash([market, opens, closes]));
}
export interface Refresh {
  initial: boolean;
  layers: number[];
  versions: Record<string, string>;
  markets: string[];
  closedMarkets: string[];
  windowMarkets: string[];
}
interface State {
  directoryAt: number;
  quotesThrough: Record<string, number>;
  windows: Record<string, number>;
  inspectionAt: number;
  events: string;
}
export function sessionAt(db: DB, market: string, now: number) {
  return db
    .prepare(
      `SELECT opens,closes,version FROM yahoo_market_sessions WHERE market=? AND observed_at<=?
 AND closes>? ORDER BY opens LIMIT 1`,
    )
    .get(market, now, now);
}

export function directoryVersions(db: DB, manifest: Manifest) {
  const result: Record<string, string> = {};
  for (const market of manifest.universe ?? []) {
    const row = db
      .prepare(
        `SELECT id FROM yahoo_member_versions WHERE scope_key=? AND member_complete=1 ORDER BY rowid DESC LIMIT 1`,
      )
      .get("universe:" + market.toUpperCase());
    if (row) result[market.toUpperCase()] = String(row.id);
  }
  return result;
}

export function planRefresh(db: DB, manifest: Manifest, now: number, previous?: State) {
  const markets = [...new Set([...(manifest.regions ?? []), ...(manifest.universe ?? [])].map((m) => m.toUpperCase()))];
  const versions = directoryVersions(db, manifest);
  const symbolWork = manifest.symbols?.length || manifest.universe?.length;
  const eligible = new Set(
    symbolWork
      ? buildCatalogTasks({ ...manifest, regions: undefined, universe: undefined, symbols: ["SAMPLE"] }, now).map(
          taskLayer,
        )
      : [],
  );
  const templates = db
    .prepare(
      `SELECT source,digest FROM (SELECT source,digest,row_number() OVER(PARTITION BY source ORDER BY rowid DESC) n
 FROM yahoo_template_versions WHERE status!='unparsed') WHERE n=1 ORDER BY source`,
    )
    .all();
  const disclosures = db
    .prepare(
      `SELECT i.symbol,e.event_date FROM company_events e JOIN instruments i ON i.id=e.instrument_id
 WHERE e.event_type='EARNINGS' AND date(e.event_date)<=date(?/1000,'unixepoch') AND
 (COALESCE(NULLIF(i.yahoo_symbol,''),i.symbol) IN (SELECT value FROM json_each(?)) OR
 COALESCE(NULLIF(i.yahoo_symbol,''),i.symbol) IN (SELECT symbol FROM yahoo_members WHERE version_id IN (SELECT value FROM json_each(?))))
 ORDER BY i.symbol,e.event_date`,
    )
    .all(now, JSON.stringify(manifest.symbols ?? []), JSON.stringify(versions));
  const events = hash([templates, disclosures]);
  const layers: number[] = [];
  const state: State = previous
    ? structuredClone(previous)
    : { directoryAt: now, quotesThrough: {}, windows: {}, inspectionAt: now, events };
  if (now >= state.directoryAt) {
    layers.push(0);
    state.directoryAt = now + day;
  }
  let next = state.directoryAt;
  const windowMarkets: string[] = [];
  const closedMarkets: string[] = [];
  for (const market of markets) {
    let rolling = 6 * 3_600_000;
    const session = sessionAt(db, market, now);
    const last = Number(
      db
        .prepare("SELECT MAX(closes) c FROM yahoo_market_sessions WHERE market=? AND observed_at<=? AND closes<=?")
        .get(market, now, now)?.c ?? 0,
    );
    if (last > (state.quotesThrough[market] ?? 0)) closedMarkets.push(market);
    // Initial L1 already covers closes at or before the request start.
    // An older session learned by L0 cannot trigger the same quote again.
    state.quotesThrough[market] = Math.max(state.quotesThrough[market] ?? now, last);
    if (session) {
      if (Number(session.opens) <= now) rolling = 300_000;
      if (eligible.has(1) || eligible.has(3)) next = Math.min(next, Number(session.closes));
      if (eligible.has(3) && Number(session.opens) > now) next = Math.min(next, Number(session.opens));
    }
    if (eligible.has(3)) {
      const windowAt = state.windows[market] ?? now;
      if (now >= windowAt || windowAt > now + rolling) {
        windowMarkets.push(market);
        state.windows[market] = now + rolling;
      }
      next = Math.min(next, state.windows[market]);
    }
  }
  if (eligible.has(1) && (!previous || closedMarkets.length)) layers.push(1);
  if (eligible.has(2)) {
    if (now >= state.inspectionAt || events !== state.events) {
      layers.push(2);
      state.inspectionAt = now + 7 * day;
      state.events = events;
    }
    next = Math.min(next, state.inspectionAt);
  }
  if (windowMarkets.length) layers.push(3);
  if (!previous && manifest.streamSeconds) layers.push(4);
  return { layers, state, next, versions, closedMarkets, windowMarkets };
}

export function scopeRefresh(refresh: Refresh | undefined, manifest: Manifest) {
  if (!refresh) return;
  const market = manifest.universe?.[0]?.toUpperCase();
  if (!market) return { ...refresh, versions: {} };
  const versions = refresh.versions[market] ? { [market]: refresh.versions[market] } : {};
  const layers = refresh.layers.filter(
    (layer) =>
      refresh.initial ||
      (layer === 1
        ? refresh.closedMarkets.includes(market)
        : layer === 3
          ? refresh.windowMarkets.includes(market)
          : true),
  );
  return { ...refresh, versions, markets: [market], layers };
}
