import { missingCoreValues } from "./yahoo-coverage-baseline.js";
import { matchesOptionRoot } from "../src/providers/yahoo-contracts.js";
import { chartWindowStatus } from "../src/services/yahoo-validation.js";
import { matchesDataId, readObservations, seriesIdentity } from "../src/providers/yahoo-observations.js";
import { buildCatalogTasks, YAHOO_CHART_INTERVALS } from "../src/providers/yahoo-catalog.js";
import { isValidIsoDate } from "../src/validation.js";
import { YAHOO_ALL_FINANCIAL_KEYS, YAHOO_SERIES_SPECS, YAHOO_SUMMARY_ALL_MODULES } from "../src/providers/yahoo-financial-catalog.js";

export function hasData(value: any): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return !!value.trim();
  if (typeof value !== "object") return typeof value !== "number" || Number.isFinite(value);
  return Object.entries(value).some(([key, v]) =>
    !/^(meta|metadata|error|count|start|total|offset|version|lang|status|timestamp|symbol|maxAge|ok)$/i.test(key) && hasData(v));
}

export function revenuePeriod(key: string, entries: any[], start = 0, end = Date.now() / 1000) {
  const period = ["EQT07_12M", "annualTotalRevenue"].includes(key) ? "12M"
    : ["EQT07_3M", "quarterlyTotalRevenue"].includes(key) ? "3M"
    : ["EQT07_TTM", "trailingTotalRevenue"].includes(key) ? "TTM" : null;
  if (!period || !Array.isArray(entries)) return null;
  const modern = key.startsWith("EQT07_");
  return entries.some(v => v && matchesDataId(key, v) && (v.periodType === period || (!modern && v.periodType === undefined)) &&
    typeof v.asOfDate === "string" && isValidIsoDate(v.asOfDate) &&
    Date.parse(v.asOfDate) / 1000 >= start && Date.parse(v.asOfDate) / 1000 < end &&
    typeof v.currencyCode === "string" && v.currencyCode.trim() &&
    Number.isFinite(modern ? v.restatedValue?.raw : v.reportedValue?.raw)) ? period : null;
}

const core = YAHOO_SERIES_SPECS.map(s => s.key);
const extras = YAHOO_ALL_FINANCIAL_KEYS.filter(k => !core.includes(k));
function symbolState() {
  return {
    kind: "", requested: new Set<string>(), returned: new Set<string>(), values: new Set<string>(),
    single: new Set<string>(), periods: new Set<string>(), modules: new Set<string>(), observedModules: new Set<string>(),
    expectedDates: new Set<number>(), dates: new Set<number>(), contracts: new Set<string>(),
    chart: new Set<string>(), news: new Set<string>(), requests: 0, discovery: 0,
  };
}
type State = ReturnType<typeof symbolState>;

function options(s: State, c: any, data: any, symbol: string, fail: (msg: string) => void) {
  const result = data?.optionChain?.result?.[0];
  const root = c.variant === "root";
  if (root && !result && data?.optionChain?.result?.length === 0) return;
  if (data?.optionChain?.result?.length !== 1 || result?.underlyingSymbol !== symbol ||
      (result.quote?.symbol !== undefined && result.quote.symbol !== symbol)) return fail("wrong option underlying");
  const requested = Number(JSON.parse(c.query_json).date);
  if (root) for (const d of result.expirationDates ?? []) s.expectedDates.add(d);
  if (!root && (!result.options?.length || c.variant !== "expiry:" + requested)) fail("missing or wrong expiry");
  for (const chain of result.options ?? []) {
    const date = chain.expirationDate;
    if (!Number.isSafeInteger(date) || date < 0 || date > 8640000000000 ||
        (!root && date !== requested) || s.dates.has(date)) {
      fail("wrong or duplicate expiry " + date);
      continue;
    }
    const code = new Date(date * 1000).toISOString().slice(2, 10).replaceAll("-", "");
    if (!Array.isArray(chain.calls) || !Array.isArray(chain.puts) || !(chain.calls.length + chain.puts.length))
      return fail("empty expiry " + date);
    for (const side of ["calls", "puts"]) {
      const suffix = new RegExp("^.+" + code + (side === "calls" ? "C" : "P") + "[0-9]{8}$");
      for (const contract of chain[side]) {
        const id = contract?.contractSymbol;
        if (contract?.expiration !== date || typeof id !== "string" || !suffix.test(id) ||
            !matchesOptionRoot(symbol, id.slice(0, -15)) || s.contracts.has(id))
          return fail("invalid expiry, side or contract ID");
        if (!Number.isFinite(contract.strike) || contract.strike <= 0 || contract.strike !== Number(id.slice(-8)) / 1000)
          return fail("invalid or mismatched option contract strike");
        s.contracts.add(id);
      }
    }
    s.dates.add(date);
  }
}

export function businessAudit(manifest: any, now: number, tasks: any[], blockers: string[], ambiguous = new Set<string>()) {
  const states = new Map<string, State>();
  function state(scope: string) {
    if (!states.has(scope)) states.set(scope, symbolState());
    return states.get(scope)!;
  }
  const required = buildCatalogTasks(manifest, now, () => []);
  const catalog = new Set(tasks.map(t => JSON.stringify([t.scope_key, t.dataset, t.variant])));
  const screens = new Map<string, { total?: number; members: Set<string>; rows: number }>();
  const regions = new Set<string>();
  const parents = new Set(tasks.map(t => t.parent_key));
  for (const t of tasks) {
    if (t.scope_key.startsWith("symbol:")) {
      const s = state(t.scope_key);
      s.requests += t.attempts;
      const query = JSON.parse(t.query_json);
      if (t.dataset === "statements" && !t.variant.startsWith("history:") && t.attempts) {
        const keys = String(query.type).split(",");
        for (const key of keys) s.requested.add(key);
        if (keys.length === 1 && t.attempts) s.single.add(keys[0]);
      }
      if (t.dataset === "summary") for (const key of String(query.modules).split(",")) s.modules.add(key);
    }
  }
  for (const symbol of manifest.symbols ?? []) state("symbol:" + symbol);
  function screen(t: any, data: any, fail: (msg: string) => void) {
    const r = data?.finance?.result?.[0];
    const variant = t.variant.replace(/^retry:/,"");
    const custom = variant.startsWith("custom:region:");
    const root = custom ? "custom:region:0" : variant.replace(/:\d+$/, ":0");
    const retry = catalog.has(JSON.stringify([t.scope_key, t.dataset, "retry:"+root]));
    if (t.terminal === "snapshot-retry" && !retry) fail("missing replacement snapshot");
    if (retry && t.variant === variant) return;
    const name = t.scope_key + "/" + (custom ? "custom:region" : variant.replace(/:\d+$/, ""));
    if (!screens.has(name)) screens.set(name, { members: new Set(), rows: 0 });
    const group = screens.get(name)!;
    if (!Number.isSafeInteger(r?.total) || r.total < 0) return fail("missing screener total");
    if (variant === root) group.total = r.total;
    if (t.terminal === "partitioned") {
      if (!parents.has(t.task_key)) fail("missing screener partitions");
      return;
    }
    const offset = Number(t.variant.split(":").at(-1));
    const requested = custom ? JSON.parse(t.body_text).offset : JSON.parse(t.query_json).start;
    if (Number(requested) !== offset || r.start !== offset) fail("screener start mismatch " + r.start);
    const rows = r.quotes ?? r.documents;
    if (!Array.isArray(rows)) return fail("empty screener shell");
    for (const row of rows) {
      if (typeof row?.symbol !== "string" || !row.symbol.trim()) return fail("missing screener symbol");
      group.members.add(row.symbol.trim());
      group.rows++;
    }
  }
  function observe(t: any, c: any, fail: (msg: string) => void) {
    const financial = t.dataset === "statements";
    if (t.dataset === "series") return; // Reconciled separately, including empty split parents.
    const metadata = financial && t.status === "limited" && t.terminal === "metadata-only";
    if (t.status !== "complete" && !metadata) return;
    // A split can contain successful series as well as omissions. Only the
    // rejected request itself is superseded, never the returned series.
    if (financial && t.terminal === "split-into-children" && [404, 422].includes(c.http_status)) return;
    if (t.dataset === "chart" && t.terminal === "retry-retained-window" && c.http_status === 422) {
      if (!catalog.has(JSON.stringify([t.scope_key, t.dataset, t.variant + ":retained"]))) fail("missing retained window");
      return;
    }
    const scope = t.scope_key;
    const s = scope.startsWith("symbol:") ? state(scope) : null;
    if (t.dataset.startsWith("discovery-")) {
      if (s && t.dataset === "discovery-page") s.discovery++;
      return;
    }
    if (c.http_status < 200 || c.http_status >= 300) return fail("no successful response");
    let data;
    try { data = JSON.parse(c.body_text); } catch { data = c.body_text; }
    if (t.dataset === "screener") return screen(t, data, fail);
    const empty = /empty|not-applicable|no-data/.test(t.terminal);
    if (!empty && !hasData(data) && !["statements", "options"].includes(t.dataset)) fail("empty business shell");
    if (!s) return;
    const symbol = scope.slice(7);
    const q = JSON.parse(c.query_json);
    switch (t.dataset) {
      case "quote": {
        const row = data?.quoteResponse?.result?.find((x: any) => x?.symbol?.toUpperCase() === symbol.toUpperCase());
        if (!row?.quoteType || !hasData({ ...row, quoteType: null, region: null })) return fail("empty or wrong quote");
        s.kind = row.quoteType;
        if (row.region) regions.add(row.region);
        break;
      }
      case "summary": {
        const modules = data?.quoteSummary?.result?.[0];
        const ids = [modules?.price?.symbol, modules?.quoteType?.symbol, modules?.symbol].filter(x => x != null);
        if (data?.quoteSummary?.error || !ids.length || ids.some(id => typeof id !== "string" || id.toUpperCase() !== symbol.toUpperCase()))
          return fail("wrong or missing summary identity");
        const meaningful = String(q.modules).split(",").filter(key => YAHOO_SUMMARY_ALL_MODULES.includes(key) && hasData(modules[key]));
        if (!meaningful.length) return fail("empty summary modules");
        for (const key of meaningful) s.observedModules.add(key);
        break;
      }
      case "statements": {
        const keys = String(q.type).split(",");
        if (!metadata && !t.variant.startsWith("history:")) {
          for (const r of readObservations(symbol, data?.timeseries?.result ?? [], keys)) {
            const time = Date.parse(r.date) / 1000;
            if (time >= Number(q.period1) && time < Number(q.period2)) s.values.add(r.key);
          }
        }
        for (const row of data?.timeseries?.result ?? []) {
          if (!Array.isArray(row?.meta?.type)) { fail("wrong financial identity"); continue; }
          for (const key of row.meta.type ?? []) {
            if (!seriesIdentity(row, symbol, key)) { fail("wrong financial symbol"); continue; }
            if (!keys.includes(key)) { fail("unexpected financial key " + key); continue; }
            if (t.variant.startsWith("history:")) continue;
            s.returned.add(key);
            if (metadata) continue;
            const period = revenuePeriod(key, row[key], Number(q.period1), Number(q.period2));
            if (period && !ambiguous.has(key)) s.periods.add(period);
          }
        }
        break;
      }
      case "chart": {
        const r = data?.chart?.result?.[0];
        if (data?.chart?.error || r?.meta?.symbol?.toUpperCase() !== symbol.toUpperCase()) return fail("wrong chart symbol or error");
        const granularity = r?.meta?.dataGranularity;
        if (granularity !== q.interval && !(q.interval === "60m" && granularity === "1h")) fail("wrong chart granularity");
        const window = chartWindowStatus(r, q, c.fetched_at);
        if (window === "valid") s.chart.add(q.interval);
        else if (typeof window === "object") fail(window.issue);
        else if (window === "malformed") fail("malformed chart window");
        else if (!empty) fail("empty chart window");
        break;
      }
      case "options": options(s, c, data, symbol, fail); break;
      case "search": for (const n of data?.news ?? []) if (n.uuid) s.news.add(n.uuid);
    }
  }
  function finish() {
    for (const region of regions) if (!manifest.regions?.includes(region))
      required.push(...buildCatalogTasks({ regions: [region], lang: manifest.lang, includeDiscovery: false }, now));
    for (const t of required) if (!catalog.has(JSON.stringify([t.scopeKey, t.dataset, t.variant])))
      blockers.push(`${t.scopeKey}/${t.dataset}/${t.variant} missing catalog task`);
    const symbols: Record<string, any> = {};
    for (const [scope, s] of states) {
      const missing = core.filter(k => !s.returned.has(k));
      const unprobed = manifest.strategy==="incremental" ? [] : extras.filter(k => !s.returned.has(k) && !s.single.has(k));
      const equity = s.kind === "EQUITY";
      const fail = (reason: string) => blockers.push(scope + " " + reason);
      if (!s.kind) fail("missing quote type");
      if ((manifest.strategy==="incremental"?core:YAHOO_ALL_FINANCIAL_KEYS).some(k => !s.requested.has(k))) fail("missing financial catalog requests");
      const missingValues = missingCoreValues(scope.slice(7), s.values);
      if (missingValues.length) fail("missing valued core fields " + missingValues.length + " including " + missingValues[0]);
      if (equity && missing.length) fail("missing core financial keys " + missing.length);
      if (equity && unprobed.length) fail("unresolved financial probes " + unprobed.length);
      if (equity) for (const p of ["12M", "3M"]) if (!s.periods.has(p)) fail("missing revenue " + p);
      if (YAHOO_SUMMARY_ALL_MODULES.some(m => !s.modules.has(m))) fail("missing summary modules");
      if (!s.observedModules.size) fail("empty summary");
      for (const interval of YAHOO_CHART_INTERVALS) if (!s.chart.has(interval)) fail("missing chart " + interval);
      if (manifest.includeDiscovery !== false && manifest.symbols?.includes(scope.slice(7)) && !s.discovery)
        fail("no discovery page completed");
      for (const d of s.expectedDates) if (!s.dates.has(d)) fail("missing expiry " + d);
      for (const d of s.dates) if (!s.expectedDates.has(d)) fail("unlisted expiry " + d);
      symbols[scope.slice(7)] = { quoteType: s.kind, requests: s.requests, coreExpected: core.length,
        coreCaptured: core.length - missing.length, coreMissing: missing.slice(0, 50), extraProbeKeys: extras.length,
        extraObserved: extras.filter(k => s.returned.has(k)).length, unprobed: unprobed.length,
        withFiniteValues: s.values.size, revenue: [...s.periods], summaryModules: s.observedModules.size,
        chartIntervals: [...s.chart], optionExpiries: { root: s.expectedDates.size, observed: s.dates.size },
        contracts: s.contracts.size, news: s.news.size };
    }
    const screeners = Object.fromEntries([...screens].map(([name, group]) => {
      const unique = group.members.size;
      if (unique !== group.total || unique !== group.rows)
        blockers.push(`${name} unique=${unique} rows=${group.rows} total=${group.total}`);
      return [name, { total: group.total, unique, rows: group.rows }];
    }));
    return { symbols, screeners };
  }
  return { observe, finish };
}
