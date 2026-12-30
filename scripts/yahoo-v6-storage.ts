import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const business = "type='table' AND name NOT GLOB 'yahoo_*' AND name NOT GLOB 'sqlite_*' AND name<>'schema_migrations'";

function compareBusiness(db: DatabaseSync, hasSource: boolean) {
  const threshold = "identical original columns and row multiset after declared provider migrations";
  if (!hasSource) return { status: "unverified", required: false, baseline: null, observed: null,
    threshold, reason: "no source snapshot" };

  const baseline = { tables: 0, rows: 0, columns: 0 };
  const observed = { ...baseline };
  const mismatches: string[] = [];
  const tables = db.prepare(`SELECT name,sql FROM original.sqlite_schema WHERE ${business} ORDER BY name`).all();
  const find = db.prepare(`SELECT sql FROM main.sqlite_schema WHERE ${business} AND name=?`);
  const hasMigration = (schema: "main" | "original") =>
    db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type='table' AND name='schema_migrations'`).get() &&
    db.prepare(`SELECT 1 FROM ${schema}.schema_migrations WHERE version='0036_provider_quality'`).get();
  const upgrade = hasMigration("main") && !hasMigration("original");
  for (const table of tables) {
    const name = String(table.name);
    const id = quote(name);
    const columns = db.prepare(`PRAGMA original.table_xinfo(${id})`).all();
    // Mirror only the documented 0035/0036 changes on the source side.
    const earnings = upgrade && name === "earnings";
    const legacy = earnings && !columns.some(c => c.name === "period_type");
    if (earnings) {
      const month = columns.find(c => c.name === "report_month");
      if (month) month.notnull = 0;
    }
    const rows = Number(db.prepare(`SELECT count(*) n FROM original.${id}`).get()!.n);
    baseline.tables++;
    baseline.columns += columns.length;
    baseline.rows += rows;
    const target = find.get(name);
    if (!target) {
      mismatches.push(`${name}: missing table`);
      continue;
    }
    // Migrations append columns. Compare the original definitions (including
    // defaults and generated column kinds) and project only those values.
    const actual = db.prepare(`PRAGMA main.table_xinfo(${id})`).all().slice(0, columns.length);
    const count = Number(db.prepare(`SELECT count(*) n FROM main.${id}`).get()!.n);
    observed.tables++;
    observed.columns += actual.length;
    observed.rows += count;
    // table_xinfo exposes the generated kind, but not its expression.
    const ddl = String(table.sql);
    const generatedChanged = columns.some(c => c.hidden) && ddl !== target.sql &&
      !String(target.sql).startsWith(ddl.slice(0, ddl.lastIndexOf(")")) + ",");
    if (!columns.length || JSON.stringify(actual) !== JSON.stringify(columns) || generatedChanged) {
      mismatches.push(`${name}: column definitions changed`);
      continue;
    }
    if (rows !== count) {
      mismatches.push(`${name}: row count ${rows} -> ${count}`);
      continue;
    }
    if (!rows) continue;
    // BINARY defeats declared NOCASE collations. typeof separates integers
    // from reals without coercing 64-bit values through JavaScript. With equal
    // totals, a matching count for every source group also rules out extras.
    const keys = (schema: string) => columns.map(c => {
      let col = quote(String(c.name));
      if (schema === "original" && upgrade) {
        if (earnings && !legacy && c.name === "report_month")
          col = "(CASE WHEN period_type<>'ANNUAL' THEN report_month END)";
        if (name === "financial_statements" && c.name === "currency")
          col = "(CASE WHEN source='investing' AND currency='USD' THEN 'UNKNOWN' ELSE currency END)";
      }
      return `typeof(${col}), ${col} COLLATE BINARY`;
    }).join(",");
    const grouped = (schema: string) => {
      const fields = keys(schema);
      const filter = legacy && schema === "main" ? "WHERE period_type='UNKNOWN'" : "";
      return `SELECT ${fields}, count(*) FROM ${schema}.${id} ${filter} GROUP BY ${fields}`;
    };
    if (db.prepare(`SELECT 1 FROM (${grouped("original")} EXCEPT ${grouped("main")}) LIMIT 1`).get())
      mismatches.push(`${name}: values or duplicate counts changed`);
  }
  return { status: mismatches.length ? "failed" : "complete", required: true, baseline, observed, threshold,
    reason: mismatches.join("; ") || "business columns and rows match expected migrations" };
}

// Capture bodies move to verified objects. The rest of each capture, keyed
// by (run_id, id), must survive the import. The caller also checks totals.
export function matchingCaptures(db: DatabaseSync): boolean {
  const columns = `run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,
    request_body,fetched_at,http_status,content_type,byte_length,digest,redacted_paths_json,dynamic,error`;
  return !db.prepare(`SELECT 1 FROM (
    SELECT ${columns} FROM original.yahoo_captures EXCEPT SELECT ${columns} FROM main.yahoo_captures
  ) LIMIT 1`).get();
}

function sqliteCheck(db: DatabaseSync) {
  const check = db.prepare("PRAGMA main.integrity_check").get()?.integrity_check;
  if (check !== "ok") return `SQLite integrity check failed: ${check}`;
  const violation = db.prepare("PRAGMA main.foreign_key_check").get();
  return violation ? `SQLite foreign key violation in ${violation.table}` : null;
}

// Index names need not resemble their table's name. Aggregate dbstat once,
// then require coverage of every owned b-tree, including implicit indexes.
function pageUsage(db: DatabaseSync, schema: "original" | "main") {
  const page = Number(db.prepare(`PRAGMA ${schema}.page_size`).get()?.page_size);
  if (!Number.isSafeInteger(page) || page <= 0) throw new Error("unknown SQLite page size");
  const trees = db.prepare(`WITH pages AS (
    SELECT name, count(*) n, sum(pgsize) bytes FROM dbstat('${schema}') GROUP BY name
  ) SELECT s.tbl_name,p.n,p.bytes FROM ${schema}.sqlite_schema s LEFT JOIN pages p ON p.name=s.name
    WHERE s.type IN ('table','index') AND s.rootpage>0`).all();
  let yahooBytes = 0, leafBytes = 0, businessBytes = 0;
  for (const tree of trees) {
    const bytes = Number(tree.bytes);
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes !== Number(tree.n) * page)
      throw new Error(`unverified page ownership for ${tree.tbl_name}`);
    const table = String(tree.tbl_name);
    if (table.startsWith("yahoo_")) yahooBytes += bytes;
    else if (!table.startsWith("sqlite_") && table !== "schema_migrations") businessBytes += bytes;
    if (table === "yahoo_leaves") leafBytes += bytes;
  }
  if (!Number.isSafeInteger(yahooBytes) || !yahooBytes) throw new Error("missing Yahoo pages");
  return { yahooBytes, businessBytes, leafBytes };
}

function compression(db: DatabaseSync, source: boolean, captures: number, objects: number,
  objectBytes: number | null, leaves: number) {
  const baseline = source ? { captures, yahooBytes: null as number | null,
    businessBytes: null as number | null, leafBytes: null as number | null } : null;
  const observed = { metadataBytes: null as number | null, businessBytes: null as number | null,
    objects, objectBytes, leaves, ratio: null as number | null };
  const report = { required: false, baseline, observed, threshold: null };
  try {
    const usage = pageUsage(db, "main");
    observed.metadataBytes = usage.yahooBytes;
    observed.businessBytes = usage.businessBytes;
    if (baseline && captures) {
      const original = pageUsage(db, "original");
      Object.assign(baseline, original);
      if (objectBytes == null) return { ...report, status: "unverified", reason: "object bytes unavailable" };
      observed.ratio = (usage.yahooBytes + objectBytes) / original.yahooBytes;
      return { ...report, status: "measured", reason: "diagnostic ratio only" };
    }
  } catch (error) {
    if (!source || captures) return { ...report, status: "unverified", reason: `dbstat unavailable: ${error}` };
  }
  return { ...report, status: source ? "not-applicable" : "unverified",
    reason: source ? "no Yahoo captures in source" : "no source snapshot" };
}

export function storageChecks(db: DatabaseSync, sourceCaptures: number | undefined,
  results: { archive: string; objects: number; objectBytes: number | null; leaves: number }, gaps: string[]) {
  const original = sourceCaptures != null;
  const business = compareBusiness(db, original);
  const sqlite = sqliteCheck(db);
  if (sqlite) gaps.push(sqlite);
  if (business.status === "failed") gaps.push(business.reason);
  const { archive, objects, objectBytes, leaves } = results;
  const failed = !!sqlite || business.status === "failed" || archive !== "complete";
  const fidelity = {
    status: failed ? "failed" : "complete", required: true, business,
    baseline: original ? "source snapshot and archive" : "archive only",
    observed: { sqlite: sqlite ?? "ok", archive }, threshold: "all required checks complete",
    reason: failed ? gaps.join("; ") : original ? "source and archive verified" : "archive verified without source comparison",
  };
  return { fidelity, compression: compression(db, original, sourceCaptures ?? 0, objects, objectBytes, leaves) };
}

export function warehouseUsage(root: string) {
  let warehouseBytes = 0, stagingBytes = 0;
  function visit(path: string, staging: boolean) {
    const stat = lstatSync(path);
    if (stat.isFile() && path !== root && path !== join(root, ".staging")) {
      warehouseBytes += stat.size;
      if (staging) stagingBytes += stat.size;
      if (!Number.isSafeInteger(warehouseBytes)) throw new Error("unsafe warehouse byte count");
    } else if (stat.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name), staging || (path === root && name === ".staging"));
    } else throw new Error(`unsafe warehouse entry: ${path}`);
  }
  try {
    if (lstatSync(root, { throwIfNoEntry: false })) visit(root, false);
    return { warehouseBytes, stagingBytes, error: null };
  } catch (error) {
    return { warehouseBytes: null, stagingBytes: null, error: String(error) };
  }
}

export function capacityChecks(bytes: number | null, totalBytes: number | null, max: number | null,
  maxTotal: number | null, warehouseError: string | null) {
  function check(baseline: string, observed: number | null, threshold: number | null, error?: string | null) {
    const required = threshold != null;
    const status = !required ? "not-configured" : observed == null ? "unverified" :
      observed > threshold ? "failed" : "complete";
    const reason = !required ? "no limit configured" : observed == null ? error ?? "archive size unavailable" :
      observed > threshold ? `${observed} bytes exceed limit ${threshold}` : "within limit";
    return { status, required, baseline, observed, threshold, reason };
  }
  const archive = check("--max-bytes", bytes, max);
  const total = check("--max-total-bytes", totalBytes, maxTotal, warehouseError);
  const required = archive.required || total.required;
  const status = [archive, total].some(c => c.status === "failed") ? "failed" :
    [archive, total].some(c => c.status === "unverified") ? "unverified" : required ? "complete" : "not-configured";
  return { status, required, archive, total, reason: `archive: ${archive.reason}; total: ${total.reason}` };
}
