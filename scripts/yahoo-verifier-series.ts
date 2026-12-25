import { isDeepStrictEqual } from "node:util";
import { YAHOO_ALL_FINANCIAL_KEYS, YAHOO_SERIES_SPECS } from "../src/providers/yahoo-financial-catalog.js";
import { readObservations, seriesIdentity } from "../src/providers/yahoo-observations.js";
import { needsSeriesPlan } from "../src/providers/yahoo-catalog.js";
import { seedCatalog } from "../src/providers/yahoo-series.js";
import type { connectArchive } from "./yahoo-verifier-archive.js";

type Archive = Awaited<ReturnType<typeof connectArchive>>;
type Capability = { status: string; checkedAt: string; httpStatus: number; historyEnd: number | null };
const pair = (symbol: string, key: string) => JSON.stringify([symbol, key]);
const staticKeys = new Set<string>(YAHOO_ALL_FINANCIAL_KEYS);

export function seriesAudit(db: any, runId: string, manifest: any, tasks: any[], blockers: string[]) {
  const run = db.prepare("SELECT * FROM yahoo_runs WHERE id=?").get(runId);
  const fields = new Map<string, any>();
  const ambiguous = new Set<string>();
  for (const f of db
    .prepare(
      `SELECT r.*,m.canonical,m.ambiguous FROM yahoo_field_registry r
      LEFT JOIN yahoo_field_mappings m USING(run_id,series_key) WHERE r.run_id=? ORDER BY series_key`,
    )
    .iterate(run.field_source ?? runId)) {
    if (![0, 1].includes(f.ambiguous) || (f.ambiguous && f.canonical != null))
      blockers.push("invalid registry mapping " + f.series_key);
    if (f.ambiguous) ambiguous.add(f.series_key);
    fields.set(f.series_key, {
      key: f.series_key,
      names: JSON.parse(f.names_json),
      unit: f.unit,
      period: f.period,
      origin: f.origin,
      canonical: f.canonical,
      ambiguous: f.ambiguous,
    });
  }
  const scopes = new Set<string>(
    tasks.filter((t) => t.scope_key.startsWith("symbol:")).map((t) => t.scope_key.slice(7).toUpperCase()),
  );
  if (scopes.size) {
    const missing = [...seedCatalog(manifest.strategy).keys()].filter((k) => !fields.has(k));
    if (missing.length) blockers.push("missing registry fields " + missing.length + " including " + missing[0]);
  }
  const plan = new Map<string, Set<string>>();
  for (const { symbol, series_key: key } of db
    .prepare("SELECT symbol,series_key FROM yahoo_series_plan WHERE run_id=?")
    .iterate(runId)) {
    if (!scopes.has(symbol) || !fields.has(key) || staticKeys.has(key))
      blockers.push("invalid series plan " + pair(symbol, key));
    if (!plan.has(symbol)) plan.set(symbol, new Set());
    plan.get(symbol)!.add(key);
  }
  const statementKeys =
    manifest.strategy === "incremental" ? new Set(YAHOO_SERIES_SPECS.map((s) => s.key)) : staticKeys;
  const fullHistory = manifest.fullHistory ?? manifest.strategy !== "incremental";
  const parents = new Map(tasks.map((t) => [t.task_key, t]));
  const requested = new Map<string, Set<string>>();
  const children = new Map<string, any[]>();
  for (const t of tasks) {
    if (!["series", "statements"].includes(t.dataset)) continue;
    if (t.parent_key) {
      if (!children.has(t.parent_key)) children.set(t.parent_key, []);
      children.get(t.parent_key)!.push(t);
    }
  }
  const previous = db.prepare(`SELECT 1 FROM yahoo_field_capabilities p JOIN yahoo_runs r ON r.id=p.run_id
    WHERE p.symbol=? AND p.series_key=? AND p.status='verified' AND r.rowid < (SELECT rowid FROM yahoo_runs WHERE id=?) LIMIT 1`);
  const capabilities = new Map<string, Capability>();
  const observations = new Map<string, any>();
  const counts = new Map<string, number>();
  const identities = new Map<string, number>();

  // Replay in insertion order. Equal observations keep the first source, while
  // the latest non-history probe replaces the capability of a split parent.
  function observe(t: any, c: any, fail: (reason: string) => void) {
    if (t.dataset !== "series" && t.dataset !== "statements") return;
    const symbol = t.scope_key.slice(7).toUpperCase();
    const q = JSON.parse(c.query_json);
    const keys = String(q.type ?? "").split(",");
    const history = t.variant.startsWith("history:");
    const start = Number(q.period1),
      end = Number(q.period2);
    if (
      !t.attempts ||
      !Number.isSafeInteger(end) ||
      !keys.every(Boolean) ||
      new Set(keys).size !== keys.length ||
      !(start >= 0 && end > start)
    )
      fail("invalid series request");
    const parent = parents.get(t.parent_key);
    const probe =
      parent?.terminal === "split-into-children" &&
      parent.dataset === t.dataset &&
      parent.variant.startsWith("history:") === history &&
      Number(JSON.parse(parent.query_json).period2) === end;
    if (!history && t.dataset === "statements" && keys.some((key) => !statementKeys.has(key)))
      fail("unexpected statement key");
    if (!history && t.dataset === "series" && !probe) {
      if (!requested.has(symbol)) requested.set(symbol, new Set());
      for (const key of keys) requested.get(symbol)!.add(key);
    }
    let body;
    try {
      body = JSON.parse(c.body_text);
    } catch {
      /* HTTP error text */
    }
    const http = c.http_status;
    const valid = http === 200 && !body?.timeseries?.error && Array.isArray(body?.timeseries?.result);
    const rows: any[] = valid ? body.timeseries.result : [];
    const missing = keys.filter((key) => !rows.some((row) => seriesIdentity(row, symbol, key)));
    const invalid = new Set<string>();
    const valued = new Set<string>();
    const cutoffs = new Map<string, number>();
    for (const r of readObservations(symbol, rows, keys, invalid)) {
      const time = r.timestamp ?? Date.parse(r.date) / 1000;
      if (time < start || time >= end) {
        if (!history || time !== end) invalid.add(r.key);
        continue;
      }
      valued.add(r.key);
      const identity = JSON.stringify([
        symbol,
        r.key,
        r.date,
        r.period,
        r.currency,
        r.basis,
        r.timestamp,
        r.basis === "shares" ? r.value : null,
      ]);
      const id = JSON.stringify([identity, r.value]);
      if (observations.has(id)) continue;
      if (fullHistory && r.basis !== "shares" && r.period !== "TTM" && time > 0)
        cutoffs.set(r.key, Math.min(cutoffs.get(r.key) ?? Infinity, time - 1));
      observations.set(id, {
        ...r,
        timestamp: r.timestamp ?? null,
        captureId: c.id,
        fetchedAt: c.fetched_at,
        backfill: Number(history),
      });
      const k = pair(symbol, r.key);
      counts.set(k, (counts.get(k) ?? 0) + 1);
      identities.set(identity, (identities.get(identity) ?? 0) + 1);
    }
    // Check exact per-key progress. Split probes reuse the current depth and
    // window. Only newly stored observations can advance to an older window.
    const depth = history ? Number(t.variant.split(":")[1]) : 0;
    if (history && (!fullHistory || !parent || !Number.isInteger(depth) || depth < 1))
      fail("unexpected history child");
    for (const child of children.get(t.task_key) ?? []) {
      if (!child.variant.startsWith("history:")) continue;
      const query = JSON.parse(child.query_json);
      const childDepth = Number(child.variant.split(":")[1]);
      if (
        history &&
        childDepth === depth &&
        t.terminal === "split-into-children" &&
        Number(query.period2) === end &&
        missing.includes(query.type)
      )
        continue;
      if (
        child.dataset !== "series" ||
        child.scope_key !== t.scope_key ||
        childDepth !== depth + 1 ||
        Number(query.period1) !== 0 ||
        !child.attempts ||
        !["complete", "limited", "restricted"].includes(child.status)
      ) {
        fail("invalid history child " + child.task_key);
        continue;
      }
      for (const key of String(query.type).split(",")) {
        if (cutoffs.get(key) !== Number(query.period2)) fail("wrong history cutoff " + key);
        cutoffs.delete(key);
      }
    }
    if (cutoffs.size) fail("missing history child " + [...cutoffs].join(","));
    const split = t.terminal === "split-into-children";
    if (split || (t.status === "complete" && missing.length)) {
      const probes = (children.get(t.task_key) ?? [])
        .filter(
          (child) =>
            child.scope_key === t.scope_key &&
            child.dataset === t.dataset &&
            child.variant.startsWith("history:") === history &&
            child.attempts &&
            ["complete", "limited", "restricted"].includes(child.status),
        )
        .map((child) => JSON.parse(child.query_json));
      const needed = missing.filter((key) => history || t.dataset === "statements" || !/_[69]M$/.test(key));
      if (
        (split && (!needed.length || keys.length < 2)) ||
        (!split && needed.length) ||
        needed.some(
          (key) => !probes.some((p) => p.type === key && Number(p.period1) === start && Number(p.period2) === end),
        )
      )
        fail("unresolved split series keys");
    }
    if (t.status === "complete" && !(split && [404, 422].includes(http))) {
      if (
        !valid ||
        (t.dataset === "series" && !split && !valued.size && !(history && !missing.length && !invalid.size))
      )
        fail("invalid series response or values");
    }
    for (const key of keys) {
      const id = pair(symbol, key);
      const prior = capabilities.get(id);
      if (history) {
        if (!prior) fail("orphan series history " + key);
        else if (valid && !missing.includes(key) && !invalid.has(key)) prior.historyEnd = end;
        continue;
      }
      let status = valued.has(key)
        ? "verified"
        : [401, 403, 451].includes(http)
          ? "restricted"
          : keys.length === 1 && [404, 410, 422].includes(http)
            ? "unsupported"
            : keys.length > 1 && [404, 422].includes(http)
              ? "omitted"
              : !valid
                ? "failed"
                : missing.includes(key)
                  ? "omitted"
                  : "metadata_only";
      if (!["verified", "restricted"].includes(status) && previous.get(symbol, key, runId)) status = "degraded";
      capabilities.set(id, {
        status,
        httpStatus: http,
        checkedAt: c.fetched_at,
        historyEnd: prior?.historyEnd ?? null,
      });
    }
  }

  async function finish(mcp: Archive) {
    for (const symbol of scopes) {
      if (!needsSeriesPlan(manifest) && !plan.has(symbol) && !requested.has(symbol)) continue;
      const due = new Set(plan.get(symbol));
      const actual = requested.get(symbol) ?? new Set<string>();
      for (const [key, f] of fields) {
        if (f.origin === "discovery") due.add(key);
        else if (manifest.strategy !== "incremental" && !staticKeys.has(key) && !due.has(key)) {
          blockers.push("missing series plan " + pair(symbol, key));
          due.add(key);
        }
      }
      const missing = [...due].filter((k) => !actual.has(k));
      if (missing.length)
        blockers.push(symbol + " missing series keys " + missing.length + " including " + missing[0]);
      const extra = [...actual].find((k) => !fields.has(k) || !due.has(k));
      if (extra) blockers.push(symbol + " unexpected series key outside registry plan " + extra);
    }
    const mapping = (key: string) => ({
      canonical: fields.get(key)?.canonical ?? null,
      ambiguous: fields.get(key)?.ambiguous ?? null,
    });
    const obs = [];
    let wrong = 0;
    for (const r of db
      .prepare(
        `SELECT * FROM yahoo_observations WHERE run_id=?
        ORDER BY symbol,series_key,as_of_date,identity_key,value`,
      )
      .iterate(runId)) {
      const id = JSON.stringify([r.identity_key, r.value]);
      const row = {
        symbol: r.symbol,
        key: r.series_key,
        date: r.as_of_date,
        period: r.period,
        currency: r.currency,
        basis: r.basis,
        value: r.value,
        timestamp: r.event_time,
        captureId: r.capture_id,
        fetchedAt: r.fetched_at,
        backfill: r.is_backfill,
      };
      if (!isDeepStrictEqual(row, observations.get(id))) wrong++;
      observations.delete(id);
      obs.push({
        ...row,
        ...mapping(row.key),
        unit: fields.get(row.key)?.unit ?? null,
        conflict: Number((identities.get(r.identity_key) ?? 0) > 1),
      });
    }
    if (observations.size || wrong)
      blockers.push(`observation mismatch missing=${observations.size} wrong/extra=${wrong}`);
    const caps = [];
    wrong = 0;
    for (const r of db
      .prepare("SELECT * FROM yahoo_field_capabilities WHERE run_id=? ORDER BY symbol,series_key")
      .iterate(runId)) {
      const id = pair(r.symbol, r.series_key);
      const row = {
        status: r.status,
        checkedAt: r.checked_at,
        httpStatus: r.http_status,
        historyEnd: r.history_end,
      };
      if (!isDeepStrictEqual(row, capabilities.get(id))) wrong++;
      capabilities.delete(id);
      caps.push({
        symbol: r.symbol,
        key: r.series_key,
        ...row,
        ...mapping(r.series_key),
        observations: counts.get(id) ?? 0,
      });
    }
    if (capabilities.size || wrong)
      blockers.push(`capability mismatch missing=${capabilities.size} wrong/extra=${wrong}`);
    const templates = db
      .prepare("SELECT * FROM yahoo_template_versions WHERE run_id=? ORDER BY source,digest")
      .all(runId)
      .map((r: any) => ({
        source: r.source,
        digest: r.digest,
        fetchedAt: r.fetched_at,
        status: r.status,
        fields: JSON.parse(r.fields_json).length,
        embedded: JSON.parse(r.keys_json).length,
      }));
    await mcp.series("fields", [...fields.values()]);
    await mcp.series("observations", obs);
    await mcp.series("capabilities", caps);
    await mcp.series("templates", templates);
  }
  return { observe, finish, ambiguous };
}
