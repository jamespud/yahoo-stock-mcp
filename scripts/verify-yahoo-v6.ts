import { existsSync, lstatSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { flattenResponseText, YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { probe } from "../src/services/yahoo-command.js";
import { versionPrefix } from "../src/services/yahoo-partitions.js";
import { importV5, type ImportReport } from "../src/storage/yahoo-import.js";
import { assertCaptureReference, assertObjectOwner, objectPath, readBody, readVerifiedObject } from "../src/storage/yahoo-objects.js";
import { closingPrint, regularPeriods } from "../src/services/yahoo-intraday.js";
import { chartWindowStatus, isClosedDailyBar } from "../src/services/yahoo-validation.js";
import { checkedDatabase, overlapsDatabase, physicalPath, withSourceSnapshot } from "./yahoo-v6-snapshot.js";
import { capacityChecks, matchingCaptures, storageChecks, warehouseUsage } from "./yahoo-v6-storage.js";

export interface VerifyResult {
  exitCode: number;
  results: Record<string, unknown>;
  gaps: string[];
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function verifyRanks(db: DatabaseSync): boolean {
  // Pages, probes and boundary checks belong to the same preset. Once a
  // retry starts, none of the first round can certify the new observation.
  const boards = new Map<string, { run: string; scope: string; round: number; root: boolean; complete: boolean }>();
  let hasScreens = false;
  for (const row of db.prepare(`SELECT run_id,scope_key,variant,status,terminal,method
    FROM yahoo_tasks WHERE dataset='screener'`).iterate()) {
    hasScreens = true;
    const variant = String(row.variant);
    if (/^(?:retry:)?custom:region:/.test(variant)) continue; // Directory membership has no original rank.
    const match = /^(retry:)?(predefined:[^:]+):(.+)$/.exec(variant);
    if (!match) return false;
    const run = String(row.run_id);
    const scope = row.scope_key + ":" + match[2];
    const key = JSON.stringify([run, scope]);
    const round = match[1] ? 2 : 1;
    let board = boards.get(key);
    if (!board || board.round < round) {
      board = { run, scope, round, root: false, complete: true };
      boards.set(key, board);
    }
    if (board.round !== round) continue;
    if (match[3] === "0" && row.method === "GET") board.root = true;
    if (row.status !== "complete" || row.terminal === "snapshot-retry" || row.terminal === "superseded")
      board.complete = false;
  }
  if (!boards.size) return !hasScreens;
  const latest = db.prepare(`SELECT id,member_complete,rank_complete,total,matched,raw_unique,gaps_json
    FROM yahoo_member_versions WHERE run_id=? AND scope_key=? AND id GLOB ?
    ORDER BY created_at DESC,rowid DESC LIMIT 1`);
  const count = db.prepare("SELECT count(*) n FROM yahoo_members WHERE version_id=? AND exchange<>''");
  for (const board of boards.values()) {
    if (!board.root || !board.complete) return false;
    const v = latest.get(board.run, board.scope, versionPrefix(board.round) + "*");
    if (!v || v.member_complete !== 1 || v.rank_complete !== 1 || v.gaps_json !== "[]" ||
        v.total !== v.matched || v.raw_unique !== v.matched || count.get(v.id)!.n !== v.matched) return false;
  }
  return true;
}

async function verifyMarkets(args: string[], transport = new YahooCaptureTransport()): Promise<VerifyResult> {
  const requests = Number(flag(args, "--max-requests"));
  const bytes = Number(flag(args, "--max-bytes"));
  const valid = Number.isSafeInteger(requests) && requests >= 2 && Number.isSafeInteger(bytes) && bytes > 0;
  const gaps: string[] = [];
  if (!valid) gaps.push("live probe requires --max-requests >= 2 and --max-bytes >= 1");
  const markets: Record<string, Awaited<ReturnType<typeof probe>>> = {};
  let requestsUsed = 0;
  let receivedBytes = 0;
  let throttled = false;
  for (const market of ["US","HK","JP"]) {
    if (!valid || requestsUsed >= requests || receivedBytes >= bytes || throttled) {
      gaps.push(market + ": unverified");
      continue;
    }
    const result = await probe(market, {
      transport, maxRequests: requests - requestsUsed, maxBytes: bytes - receivedBytes,
    });
    markets[market] = result;
    requestsUsed += result.requestsUsed;
    receivedBytes += result.bytes;
    throttled = result.checks.some(check => check.status === 429);
    gaps.push(...result.diagnostics.map(item => market + ": " + item));
  }
  const checks = Object.values(markets);
  const failed = checks.some(r => r.status === "failed");
  const complete = checks.length === 3 && checks.every(r => r.status === "complete");
  return {
    exitCode: failed ? 1 : complete ? 0 : 2,
    results: { live: failed ? "failed" : complete ? "complete" : valid ? "limited" : "unverified",
      liveScope: "market controls", markets, requestsUsed, receivedBytes },
    gaps,
  };
}

// Compare only rows for which the standard writer committed a receipt. A later
// compact refresh can legitimately own a row without an archive capture.
async function verifyProjectedBars(db: DatabaseSync) {
  const daily = db.prepare(`SELECT close,yahoo_observed_at_ms FROM daily_bars
    WHERE instrument_id=? AND trade_date=? AND source='yahoo'`);
  const intraday = db.prepare(`SELECT close,yahoo_observed_at_ms FROM intraday_bars
    WHERE instrument_id=? AND bar_interval=? AND ts=? AND source='yahoo'`);
  let checked = 0;
  const withheld = db.prepare("SELECT 1 FROM sqlite_master WHERE name='yahoo_intraday_evidence'").get()
    ? db.prepare(`SELECT 1 FROM yahoo_intraday_evidence e
        JOIN yahoo_projection_receipts p USING(run_id,capture_id,instrument_id)
        WHERE instrument_id=? AND bar_interval=? AND ts=? AND observed_ms>=? AND status IN ('disputed','conflict')`)
    : null;
  const receipts = db.prepare(`SELECT c.id,c.run_id,c.query_json,c.fetched_at,p.instrument_id,
      json_type(r.calendar_json,'$.recheck') AS paired,
      json_extract(r.calendar_json,'$.publication') AS publication
    FROM yahoo_projection_receipts p JOIN yahoo_captures c ON c.run_id=p.run_id AND c.id=p.capture_id
    JOIN yahoo_runs r ON r.id=c.run_id WHERE c.dataset='chart'`);
  for (const row of receipts.iterate()) {
    const id = String(row.id);
    const query = JSON.parse(String(row.query_json));
    const body = await readBody(db, String(row.run_id), id);
    const result = JSON.parse(body.toString("utf8")).chart.result[0];
    const observed = Date.parse(String(row.fetched_at));
    // Recheck receipts cover the paired subset of each original HTTP response.
    const published = row.paired ? JSON.parse(String(row.publication))?.[id]?.starts : undefined;
    if (row.paired && (!Array.isArray(published) || !published.length))
      throw new Error(`missing recheck publication for ${id}`);
    const pending = published && new Set<number>(published);
    const isDaily = query.interval === "1d";
    const periods = isDaily ? [] : regularPeriods(result.meta);
    const validation = isDaily ? chartWindowStatus(result, query, String(row.fetched_at)) : null;
    const skipped = validation && typeof validation === "object" ? validation.skipped : undefined;
    for (const [i, ts] of result.timestamp.entries()) {
      const close = result.indicators.quote[0].close[i];
      if (!Number.isSafeInteger(ts) || ts < Number(query.period1) || ts >= Number(query.period2) ||
          close == null || (isDaily && !isClosedDailyBar(result.meta, ts, String(row.fetched_at)))) continue;
      if (pending && !pending.delete(ts)) continue;
      const iso = new Date(ts * 1000).toISOString();
      const timestamp = iso.slice(0, 19).replace("T", " ");
      const bar = isDaily ? daily.get(row.instrument_id, iso.slice(0, 10))
        : intraday.get(row.instrument_id, query.interval, timestamp);
      if (!bar && (skipped?.has(i) || closingPrint(periods, ts) ||
          (!isDaily && withheld?.get(row.instrument_id, query.interval, timestamp, observed)))) continue;
      if (bar && Number(bar.yahoo_observed_at_ms) > observed) continue;
      if (!bar || bar.yahoo_observed_at_ms !== observed || bar.close == null || Number(bar.close) !== close)
        throw new Error(`standard bar mismatch: ${id} at ${iso}`);
      checked++;
    }
    if (pending?.size) throw new Error(`unknown published timestamp for ${id}`);
  }
  return checked;
}

function reportPath(args: string[]): string | undefined {
  if (!args.includes("--output")) return;
  const out = flag(args, "--output");
  if (!out || out.startsWith("--")) throw new Error("missing output path");
  if (lstatSync(out, { throwIfNoEntry: false })) throw new Error("output already exists");
  const path = join(realpathSync(dirname(resolve(out))), basename(out));
  for (const key of ["--source", "--db", "--target"]) {
    const value = flag(args, key);
    if (!value) continue;
    if (overlapsDatabase(path, physicalPath(value))) {
      throw new Error("output overlaps archive or SQLite files");
    }
  }
  return path;
}

export async function verifyV6(args: string[], transport?: YahooCaptureTransport): Promise<VerifyResult> {
  const invalid = (message: string): VerifyResult => ({ exitCode: 1, results: { live: "unverified" }, gaps: [message] });
  let output: string | undefined;
  try {
    output = reportPath(args);
  } catch (error) {
    return invalid(`invalid --output: ${error instanceof Error ? error.message : error}`);
  }
  const split = args.includes("--space-policy");
  if (split && flag(args, "--space-policy") !== "split") return invalid("invalid --space-policy");
  if (split && args.includes("--baseline-bytes")) return invalid("--space-policy split excludes --baseline-bytes");
  if (args.includes("--live") && (split || args.includes("--max-total-bytes")))
    return invalid("--space-policy split and --max-total-bytes are offline only");
  for (const name of ["--source", "--target", "--db", "--space-policy", "--output",
    "--baseline-bytes", "--max-bytes", "--max-total-bytes"]) {
    if (args.some(arg => arg.startsWith(name + "="))) return invalid(`use ${name} VALUE`);
    if (!args.includes(name)) continue;
    const value = flag(args, name);
    if (!value || value.startsWith("--") || args.indexOf(name) !== args.lastIndexOf(name))
      return invalid(`invalid or repeated ${name}`);
  }
  for (const name of ["--baseline-bytes", "--max-bytes", "--max-total-bytes"]) {
    const value = Number(flag(args, name));
    if (args.includes(name) && (!Number.isSafeInteger(value) || value <= 0)) return invalid(`invalid ${name}`);
  }
  const done = (result: VerifyResult) => {
    if (output) {
      try {
        // Exclusive creation also protects against replacement after the initial path check.
        writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      } catch (error) {
        return { ...result, exitCode: 1, gaps: [...result.gaps, `cannot write --output: ${String(error)}`] };
      }
    }
    return result;
  };
  const source = flag(args, "--source");
  const target = flag(args, "--target");
  if (source && !target) return invalid("--source requires --target");
  if (split && flag(args, "--db") && target) return invalid("choose --db or --target");
  try {
    if (source && target && overlapsDatabase(physicalPath(target), realpathSync(source)))
      return invalid("target overlaps source or SQLite sidecars");
    const run = (path?: string) => verifyArchive(args, split, path, output, transport);
    const result = split && source && target ? await withSourceSnapshot(source, run) : await run(source);
    return done(result);
  } catch (error) {
    return invalid(`verification failed: ${String(error)}`);
  }
}

async function verifyArchive(args: string[], split: boolean, sourceFlag?: string, output?: string,
  transport?: YahooCaptureTransport): Promise<VerifyResult> {
  let dbFlag = flag(args, "--db") ?? flag(args, "--target");
  let baselineBytes = args.includes("--baseline-bytes") ? Number(flag(args, "--baseline-bytes")) : null;
  let imported: ImportReport | undefined;
  if (sourceFlag) {
    const targetFlag = flag(args, "--target")!;
    try {
      baselineBytes = statSync(sourceFlag).size;
      imported = await importV5(sourceFlag, targetFlag, false);
      dbFlag = join(resolve(targetFlag), basename(sourceFlag));
    } catch (error) {
      return {
        exitCode: 1,
        results: { live: "unverified" },
        gaps: [`v5 import failed: ${String(error instanceof Error ? error.message : error)}`],
      };
    }
  }
  if (args.includes("--live") && !args.includes("--packed") && !sourceFlag && !flag(args, "--db") &&
      (!dbFlag || !existsSync(dbFlag) || (statSync(dbFlag).isDirectory() && !readdirSync(dbFlag).length))) {
    return verifyMarkets(args, transport);
  }
  let dbPath = dbFlag;
  if (dbFlag && statSync(dbFlag, { throwIfNoEntry: false })?.isDirectory()) {
    const databases = readdirSync(dbFlag, { recursive: true })
      .map(String)
      .filter((name) => name.endsWith(".db") || name.endsWith(".sqlite"));
    dbPath = databases.length === 1 ? join(resolve(dbFlag), databases[0]) : join(resolve(dbFlag), "stocks.db");
  }
  const live = "unverified";

  if (!dbPath) return { exitCode: 1, results: { live }, gaps: ["missing --db or --target"] };
  if (!statSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    return { exitCode: 1, results: { live }, gaps: [`missing database: ${dbPath}`] };
  }
  const maxBytes = args.includes("--live") ? null : Number(flag(args, "--max-bytes")) || null;
  const maxTotal = Number(flag(args, "--max-total-bytes")) || null;
  const strictSize = split || maxBytes != null || maxTotal != null;
  if (output && overlapsDatabase(output, realpathSync(dbPath))) throw new Error("output overlaps SQLite files");
  if (strictSize) dbPath = checkedDatabase(dbPath);
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  const conn = { db: raw, path: dbPath, close: () => raw.close() };
  try {
    if (split && sourceFlag) raw.prepare("ATTACH DATABASE ? AS original").run(sourceFlag);
    if (strictSize) {
      raw.exec("BEGIN");
      const size = lstatSync(dbPath + "-wal", { throwIfNoEntry: false })?.size ?? 0;
      const page = Number(raw.prepare("PRAGMA main.page_size").get()?.page_size);
      if (size && (size < 32 || (size - 32) % (page + 24) !== 0)) throw new Error("truncated target WAL");
    }
    const tables = new Set(conn.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row: any) => String(row.name)));
    const required = ["yahoo_runs", "yahoo_captures", "yahoo_capture_refs", "yahoo_objects", "yahoo_inputs"];
    const missingTables = required.filter((name) => !tables.has(name));
    const results: Record<string, unknown> = { live, ...(imported ? { imported } : {}) };
    const gaps: string[] = [];
    if (missingTables.length) {
      gaps.push(`missing tables: ${missingTables.join(", ")}`);
      return { exitCode: 1, results, gaps };
    }
    const runs = Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_runs").get() as any).c);
    const captures = Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_captures").get() as any).c);
    const objects = Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_objects").get() as any).c);
    const refs = Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_capture_refs").get() as any).c);
    const missingRefs = Number((conn.db.prepare(
      `SELECT COUNT(*) c FROM yahoo_capture_refs r
       LEFT JOIN yahoo_objects o ON o.digest = r.object_digest
       WHERE o.digest IS NULL`
    ).get() as any).c);
    const missingCaptureMetadata = Number((conn.db.prepare(
      `SELECT COUNT(*) c FROM yahoo_capture_refs r
       LEFT JOIN yahoo_captures c ON c.run_id = r.run_id AND c.id = r.capture_id
       WHERE c.id IS NULL`
    ).get() as any).c);
    const missingCaptureRefs = Number(conn.db.prepare(
      `SELECT COUNT(*) c FROM yahoo_captures c LEFT JOIN yahoo_capture_refs r
       ON c.run_id=r.run_id AND c.id=r.capture_id WHERE r.capture_id IS NULL`
    ).get()!.c);
    // A resume trusts these receipts for every projected dataset, including
    // quotes and options that have no corresponding daily or intraday bar.
    const invalidReceipts = tables.has("yahoo_projection_receipts") ? Number(conn.db.prepare(
      `SELECT COUNT(*) n FROM yahoo_projection_receipts p
       LEFT JOIN yahoo_captures c ON c.run_id=p.run_id AND c.id=p.capture_id
       LEFT JOIN instruments i ON i.id=p.instrument_id
       WHERE c.id IS NULL OR c.digest IS NOT p.digest OR i.id IS NULL`
    ).get()!.n) : 0;
    const objectRows = conn.db.prepare("SELECT digest,bytes,kind,root_path FROM yahoo_objects ORDER BY digest").all() as any[];
    let storedBytes = 0;
    let missingFiles = 0;
    let corruptObjects = 0;
    const verifiedRoots = new Set<string>();
    const empty = new Set<string>();
    const leafCounts = new Map<string, number>();
    for (const row of objectRows) {
      try {
        const root = String(row.root_path);
        if (split && !verifiedRoots.has(root)) {
          assertObjectOwner(raw, root);
          verifiedRoots.add(root);
        }
        const digest = String(row.digest);
        const stat = lstatSync(objectPath(root, digest), { throwIfNoEntry: false });
        if (!stat) {
          missingFiles++;
          continue;
        }
        storedBytes += stat.size;
        const body = readVerifiedObject(root, digest, Number(row.bytes));
        if (!body.length) empty.add(digest);
        const flattened = flattenResponseText(body.toString("utf8"), "application/json");
        leafCounts.set(digest, flattened.leaves.length);
      } catch {
        corruptObjects++;
      }
    }
    let leafMismatch = 0;
    let evidenceOnly = 0;
    let mismatchedRefs = 0;
    let leaves = 0;
    for (const ref of conn.db.prepare(
      `SELECT r.run_id,r.capture_id,r.object_digest,r.leaf_count,c.dataset,c.error,c.http_status
       FROM yahoo_capture_refs r JOIN yahoo_captures c ON c.run_id=r.run_id AND c.id=r.capture_id`
    ).iterate()) {
      try {
        assertCaptureReference(conn.db, String(ref.run_id), String(ref.capture_id));
      } catch (error) {
        if (++mismatchedRefs <= 5) gaps.push(`capture ${ref.capture_id}: ${String(error)}`);
      }
      const digest = String(ref.object_digest);
      const stripped = empty.has(digest) && (ref.dataset === "discovery-page" || ref.dataset === "discovery-asset" ||
        (ref.error != null && ref.http_status === 0));
      if (stripped) evidenceOnly++;
      const actualLeaves = stripped ? 0 : leafCounts.get(digest);
      if (actualLeaves === undefined) continue;
      leaves += actualLeaves;
      if (actualLeaves !== Number(ref.leaf_count)) leafMismatch++;
    }
    const repeated = Number((conn.db.prepare(
      `SELECT COUNT(*) c FROM (
         SELECT c.run_id,c.task_key,COUNT(DISTINCT object_digest) n
         FROM yahoo_capture_refs r JOIN yahoo_captures c ON c.run_id=r.run_id AND c.id=r.capture_id
         WHERE c.http_status BETWEEN 200 AND 299 AND c.error IS NULL
         GROUP BY c.run_id,c.task_key HAVING n > 1
       )`
    ).get() as any).c);
    const dbBytes = statSync(dbPath).size;
    const walBytes = statSync(dbPath + "-wal", { throwIfNoEntry: false })?.size ?? 0;
    const objectBytes = strictSize && (missingFiles || corruptObjects) ? null : storedBytes;
    const totalBytes = objectBytes == null ? null : dbBytes + walBytes + objectBytes;
    const { warehouseBytes, stagingBytes, error } = warehouseUsage(dbPath + "-warehouse");
    const combined = totalBytes == null || warehouseBytes == null ? null : totalBytes + warehouseBytes;
    const capacity = capacityChecks(Number.isSafeInteger(totalBytes) ? totalBytes : null,
      Number.isSafeInteger(combined) ? combined : null, maxBytes, maxTotal, error);
    const limitFailed = capacity.required && capacity.status !== "complete";
    const ratioFailed = baselineBytes != null && totalBytes != null && totalBytes > Math.floor(baselineBytes * 0.25);
    const changedCaptures = split && imported && (imported.captures !== captures || imported.leaves !== leaves ||
      (captures > 0 && !matchingCaptures(raw)));
    const archive = !runs || !captures || changedCaptures || missingCaptureRefs || invalidReceipts || mismatchedRefs || repeated || missingRefs ||
      missingCaptureMetadata || missingFiles || corruptObjects || leafMismatch ? "failed" : "complete";
    results.archive = archive;
    results.mismatchedRefs = mismatchedRefs;
    results.invalidReceipts = invalidReceipts;
    results.baselineBytes = baselineBytes;
    // Keep the original space verdict visible. Only the default policy gates on 25%.
    results.space = limitFailed || ratioFailed ? "failed" :
      baselineBytes == null || totalBytes == null ? "unverified" : "complete";
    results.captures = String(captures);
    results.objects = String(objects);
    results.refs = String(refs);
    results.runs = String(runs);
    results.missingRefs = missingRefs;
    results.missingCaptureMetadata = missingCaptureMetadata;
    results.missingFiles = missingFiles;
    results.corruptObjects = corruptObjects;
    results.leafMismatch = leafMismatch;
    results.missingCaptureRefs = missingCaptureRefs;
    results.evidenceOnly = evidenceOnly;
    results.leaves = leaves;
    results.rankComplete = repeated === 0 && verifyRanks(conn.db);
    results.storedBytes = totalBytes;
    results.dbBytes = dbBytes;
    results.walBytes = walBytes;
    results.objectBytes = objectBytes;
    results.warehouseBytes = warehouseBytes;
    results.stagingBytes = stagingBytes;
    results.totalWithWarehouseBytes = combined;
    if (changedCaptures) gaps.push("source capture metadata or archive totals changed");
    if (!runs) gaps.push("no yahoo runs");
    if (!captures) gaps.push("no Yahoo captures");
    if (missingCaptureRefs) gaps.push(`missing capture refs: ${missingCaptureRefs}`);
    if (invalidReceipts) gaps.push(`invalid projection receipts: ${invalidReceipts}`);
    if (missingRefs) gaps.push(`missing object refs: ${missingRefs}`);
    if (missingCaptureMetadata) gaps.push(`missing capture metadata: ${missingCaptureMetadata}`);
    if (missingFiles) gaps.push(`missing object files: ${missingFiles}`);
    if (corruptObjects) gaps.push(`corrupt object files: ${corruptObjects}`);
    if (leafMismatch) gaps.push(`leaf count mismatches: ${leafMismatch}`);
    if (repeated) gaps.push(`repeated capture keys with conflicting snapshots: ${repeated}`);
    if (ratioFailed && !split) gaps.push(`archive bytes exceed limit: ${totalBytes}`);
    const checks = split ? storageChecks(raw, imported?.captures, { archive, objects, objectBytes, leaves }, gaps) : null;
    for (const limit of [capacity.archive, capacity.total]) {
      if (limit.required && limit.status !== "complete") gaps.push(`${limit.baseline}: ${limit.reason}`);
    }
    if (checks) {
      results.spacePolicy = "split";
      results.storage = { ...checks, capacity };
    }
    results.projectedBars = "unverified";
    if (results.archive === "complete" && tables.has("yahoo_projection_receipts") &&
        conn.db.prepare("SELECT 1 FROM pragma_table_info('daily_bars') WHERE name='yahoo_observed_at_ms'").get()) {
      try {
        const checked = await verifyProjectedBars(conn.db);
        results.checkedCloses = checked;
        if (checked) results.projectedBars = "complete";
      } catch (error) {
        results.projectedBars = "failed";
        gaps.push(`projection: ${String(error)}`);
      }
    }
    // Packed replay takes its own SQLite snapshot with VACUUM INTO.
    if (strictSize) raw.exec("COMMIT");
    if (args.includes("--packed")) {
      if (!runs || results.archive !== "complete") {
        results.packed = "unverified";
        gaps.push("packed replay requires a valid archive");
      } else {
        try {
          const { verifyPacked } = await import("./yahoo-v6-packed.js");
          const audit = await verifyPacked(conn.db);
          if (audit.captures !== captures || audit.leaves !== leaves) throw new Error("archive totals changed");
          results.packedAudit = audit;
          results.packed = "complete";
        } catch (error) {
          results.packed = "failed";
          gaps.push(`packed MCP: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    let liveExit = 0;
    if (args.includes("--live")) {
      const controls = await verifyMarkets(args, transport);
      Object.assign(results, controls.results);
      gaps.push(...controls.gaps);
      liveExit = controls.exitCode;
    }
    const failed = results.archive === "failed" || results.projectedBars === "failed" || limitFailed ||
      (!split && ratioFailed) || checks?.fidelity.status === "failed";
    const exitCode = failed || results.packed === "failed" ? 1 : liveExit;
    return { exitCode, results, gaps };
  } finally {
    conn.close();
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const result = await verifyV6(process.argv.slice(2));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.exitCode;
}
