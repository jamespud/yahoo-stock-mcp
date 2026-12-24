import { sqliteDatabase } from "./sqlite.js";
import {
  addName,
  mappingOf,
  registerField,
  seedCatalog,
  type FieldCatalog,
  type SeriesField,
} from "../providers/yahoo-series.js";
import type { TemplateField } from "../providers/yahoo-template-parser.js";
import type { Capture, Manifest } from "../providers/yahoo-contracts.js";

export interface TemplateEvidence {
  fields: TemplateField[];
  keys: string[];
  source: string;
  failed: boolean;
}

function addEmbedded(fields: FieldCatalog, key: string) {
  if (!fields.has(key))
    fields.set(key, {
      key,
      period: key.split("_")[1] ?? key.match(/^(annual|quarterly|trailing)/)?.[0] ?? "",
      unit: "",
      names: {},
      ambiguous: false,
    });
}

/** The bundle is the minimum. A broken or incomplete template must never prune prior IDs. */
export function currentCatalog(db: any, strategy: Manifest["strategy"]): FieldCatalog {
  const fields = seedCatalog(strategy);
  for (const row of db
    .prepare(
      `SELECT fields_json,keys_json FROM yahoo_template_versions
      WHERE status != 'unparsed' GROUP BY source,digest ORDER BY min(rowid)`,
    )
    .iterate()) {
    for (const f of JSON.parse(row.fields_json)) registerField(fields, f, strategy);
    for (const k of JSON.parse(row.keys_json)) addEmbedded(fields, k);
  }
  return fields;
}

// Within a layout and frequency, two IDs claiming the same row cannot safely
// share a canonical name. Block both until the change is reconciled.
function quarantineAliases(db: any, runId: string, incoming?: FieldCatalog) {
  const duplicates = db
    .prepare(
      `SELECT n.key AS layout,claim.value AS name,group_concat(r.series_key) AS keys
       FROM yahoo_field_registry r, json_each(r.names_json) n,
         json_each(CASE WHEN n.type='array' THEN n.value ELSE json_array(n.value) END) claim
       WHERE r.run_id=? AND r.series_key GLOB 'EQ*'
       GROUP BY n.key,claim.value,r.period HAVING count(*)>1`,
    )
    .all(runId);
  const block = db.prepare(
    "UPDATE yahoo_field_mappings SET ambiguous=1,canonical=NULL WHERE run_id=? AND series_key=? AND ambiguous=0",
  );
  let drift = false;
  for (const row of duplicates) {
    for (const key of row.keys.split(",")) {
      block.run(runId, key);
      // A repeated claim still signals drift even if the snapshot already blocked both IDs.
      const names = incoming?.get(key)?.names[row.layout];
      if (Array.isArray(names) ? names.includes(row.name) : names === row.name) drift = true;
    }
  }
  return drift;
}

export function writeSnapshot(db: any, runId: string, fields: FieldCatalog, origin = "snapshot") {
  const insert = db.prepare("INSERT OR IGNORE INTO yahoo_field_registry VALUES (?,?,?,?,?,?)");
  const map = db.prepare("INSERT OR IGNORE INTO yahoo_field_mappings VALUES (?,?,?,?)");
  for (const f of fields.values()) {
    insert.run(runId, f.key, f.period, f.unit, JSON.stringify(f.names), origin);
    map.run(runId, f.key, mappingOf(f), Number(f.ambiguous));
  }
  if (origin === "snapshot") quarantineAliases(db, runId);
}

export function pinnedKeys(db: any, runId: string): string[] {
  return db
    .prepare("SELECT series_key FROM yahoo_field_registry WHERE run_id=? ORDER BY series_key")
    .all(runId)
    .map((r: any) => r.series_key);
}

// Called inside the same transaction as the stripped capture and new probe tasks.
export function recordTemplate(
  db: any,
  runId: string,
  capture: Pick<Capture, "digest" | "fetchedAt">,
  evidence: TemplateEvidence,
) {
  const incoming: FieldCatalog = new Map();
  const strategy = db
    .prepare("SELECT json_extract(manifest_json,'$.strategy') AS strategy FROM yahoo_runs WHERE id=?")
    .get(runId).strategy;
  for (const f of evidence.fields) registerField(incoming, f, strategy);
  for (const k of evidence.keys) addEmbedded(incoming, k);
  const old = db.prepare("SELECT names_json,unit FROM yahoo_field_registry WHERE run_id=? AND series_key=?");
  const quarantine = db.prepare(
    "UPDATE yahoo_field_mappings SET ambiguous=1,canonical=NULL WHERE run_id=? AND series_key=?",
  );
  const enrich = db.prepare("UPDATE yahoo_field_registry SET names_json=?,unit=? WHERE run_id=? AND series_key=?");
  const promote = db.prepare(
    "UPDATE yahoo_field_mappings SET canonical=? WHERE run_id=? AND series_key=? AND ambiguous=0",
  );
  let drift = false;
  const additions: FieldCatalog = new Map();
  for (const [key, field] of incoming) {
    const known = old.get(runId, key);
    if (!known) {
      if (field.ambiguous) drift = true;
      additions.set(key, field);
      continue;
    }
    const names: SeriesField["names"] = JSON.parse(known.names_json);
    const prior = Object.values(names).flat();
    const claims = Object.entries(field.names);
    let conflict = field.ambiguous || Boolean(known.unit && field.unit && known.unit !== field.unit);
    let changed = !known.unit && Boolean(field.unit);
    for (const [layout, claim] of claims) {
      for (const name of Array.isArray(claim) ? claim : [claim]) {
        // A different layout can legitimately have its own name. Compare an existing layout first.
        if (names[layout] ? names[layout] !== name : prior.length > 0 && !prior.includes(name)) conflict = true;
        if (addName(names, layout, name)) changed = true;
      }
    }
    if (changed) enrich.run(JSON.stringify(names), known.unit || field.unit, runId, key);
    if (conflict) {
      quarantine.run(runId, key);
      drift = true;
    } else if (!prior.length && claims.length) {
      // Embedded page requests can precede the layout that names their IDs.
      promote.run(mappingOf(field), runId, key);
    }
  }
  writeSnapshot(db, runId, additions, "discovery");
  if (evidence.fields.length && quarantineAliases(db, runId, incoming)) drift = true;
  db.prepare("INSERT OR IGNORE INTO yahoo_template_versions VALUES (?,?,?,?,?,?,?)").run(
    runId,
    evidence.source,
    capture.digest,
    capture.fetchedAt,
    JSON.stringify(evidence.fields),
    JSON.stringify(evidence.keys),
    evidence.failed ? "unparsed" : drift ? "drift" : additions.size ? "expanded" : "parsed",
  );
  return [...additions.keys()];
}

// Incremental scheduling uses only the latest probe for each (symbol,key).
export function keysDue(db: any, symbol: string, keys: string[], now: number) {
  const until = new Map<string, number>();
  const rows = db
    .prepare(
      `SELECT series_key,status,checked_at FROM (
    SELECT *,row_number() OVER (PARTITION BY series_key ORDER BY checked_at DESC,rowid DESC) AS rn
    FROM yahoo_field_capabilities WHERE symbol=?) WHERE rn=1`,
    )
    .iterate(symbol);
  for (const r of rows) {
    const days =
      r.status === "unsupported" ? 30 : r.status === "metadata_only" || r.status === "restricted" ? 7 : 0;
    if (days) until.set(r.series_key, Date.parse(r.checked_at) + days * 86400000);
  }
  return keys.filter((k) => (until.get(k) ?? 0) <= now);
}

export interface SeriesFilter {
  runId?: string;
  view?: "fields" | "observations" | "templates" | "capabilities";
  key?: string;
  symbol?: string;
  offset?: number;
  limit?: number;
}

export async function queryYahooSeries(filter: SeriesFilter = {}) {
  const db = await sqliteDatabase();
  const view = filter.view ?? "observations";
  const runId: string | null =
    filter.runId ??
    db.prepare("SELECT id FROM yahoo_runs ORDER BY started_at DESC,rowid DESC LIMIT 1").get()?.id ??
    null;
  const params: any[] = [runId];
  const where = ["t.run_id=?"];
  if (filter.symbol && (view === "observations" || view === "capabilities")) {
    where.push("t.symbol=?");
    params.push(filter.symbol.trim().toUpperCase());
  }
  if (filter.key && view !== "templates") {
    where.push("t.series_key=?");
    params.push(filter.key);
  }
  const mapping = "LEFT JOIN yahoo_field_mappings m USING(run_id,series_key)";
  const q = {
    observations: [
      `t.symbol,t.series_key AS key,t.as_of_date AS date,t.period,t.currency,t.basis,t.value,
      t.event_time AS timestamp,t.capture_id AS captureId,t.fetched_at AS fetchedAt,t.is_backfill AS backfill,
      m.canonical,m.ambiguous,f.unit,
      EXISTS(SELECT 1 FROM yahoo_observations o WHERE o.run_id=t.run_id AND o.identity_key=t.identity_key AND o.value<>t.value) AS conflict`,
      "yahoo_observations t " + mapping + " LEFT JOIN yahoo_field_registry f USING(run_id,series_key)",
      "t.symbol,t.series_key,t.as_of_date,t.identity_key,t.value",
    ],
    fields: [
      "t.series_key AS key,t.names_json AS names,t.unit,t.period,t.origin,m.canonical,m.ambiguous",
      "yahoo_field_registry t " + mapping,
      "t.series_key",
    ],
    templates: [
      "t.source,t.digest,t.fetched_at AS fetchedAt,t.status,json_array_length(t.fields_json) AS fields,json_array_length(t.keys_json) AS embedded",
      "yahoo_template_versions t",
      "t.source,t.digest",
    ],
    capabilities: [
      `t.symbol,t.series_key AS key,t.status,t.http_status AS httpStatus,t.checked_at AS checkedAt,
      t.history_end AS historyEnd,m.canonical,m.ambiguous,
      (SELECT count(*) FROM yahoo_observations o WHERE o.run_id=t.run_id AND o.symbol=t.symbol AND o.series_key=t.series_key) AS observations`,
      "yahoo_field_capabilities t " + mapping,
      "t.symbol,t.series_key",
    ],
  }[view];
  const offset = filter.offset ?? 0,
    limit = filter.limit ?? 100;
  if (!q || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500)
    throw new Error("Invalid series query");
  const rows: any[] = db
    .prepare(`SELECT ${q[0]} FROM ${q[1]} WHERE ${where.join(" AND ")} ORDER BY ${q[2]} LIMIT ? OFFSET ?`)
    .all(...params, limit + 1, offset);
  if (view === "fields") for (const row of rows) row.names = JSON.parse(row.names);
  return { runId, view, rows: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

export function registrySummary(db: any, runId: string) {
  const grouped = (table: "yahoo_field_capabilities" | "yahoo_template_versions"): Record<string, number> =>
    Object.fromEntries(
      db
        .prepare(`SELECT status,count(*) n FROM ${table} WHERE run_id=? GROUP BY status`)
        .all(runId)
        .map((r: any) => [r.status, r.n]),
    );
  const fields = db
    .prepare(
      `SELECT count(*) AS fields,coalesce(sum(ambiguous),0) ambiguous
    FROM yahoo_field_mappings WHERE run_id=?`,
    )
    .get(runId);
  const counts = db
    .prepare(
      `SELECT count(*) observations,coalesce(sum(is_backfill),0) backfilled,
    count(DISTINCT series_key) valuedKeys FROM yahoo_observations WHERE run_id=?`,
    )
    .get(runId);
  const conflicts = db
    .prepare(
      `SELECT count(*) n FROM (SELECT 1 FROM yahoo_observations WHERE run_id=?
    GROUP BY identity_key HAVING count(*)>1)`,
    )
    .get(runId).n;
  return {
    ...fields,
    ...counts,
    conflicts,
    templates: grouped("yahoo_template_versions"),
    capabilities: grouped("yahoo_field_capabilities"),
  };
}
