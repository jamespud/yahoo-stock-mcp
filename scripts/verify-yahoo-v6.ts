import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { flattenResponseText, YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { probe } from "../src/services/yahoo-command.js";
import { versionPrefix } from "../src/services/yahoo-partitions.js";
import { importV5 } from "../src/storage/yahoo-import.js";

export interface VerifyResult {
  exitCode: number;
  results: Record<string, unknown>;
  gaps: string[];
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function objectPath(rootPath: string, digest: string): string {
  return join(resolve(rootPath), "objects", `${digest}.gz`);
}

function directoryBytes(root: string): number {
  if (!existsSync(root)) return 0;
  let total = 0;
  for (const item of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (item.isFile()) total += statSync(join(item.parentPath, item.name)).size;
  }
  return total;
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

export async function verifyV6(args: string[], transport?: YahooCaptureTransport): Promise<VerifyResult> {
  const output = flag(args, "--output");
  const done = (result: VerifyResult) => {
    if (output) writeFileSync(resolve(output), JSON.stringify(result, null, 2) + "\n", "utf8");
    return result;
  };
  let dbFlag = flag(args, "--db") ?? flag(args, "--target");
  const sourceFlag = flag(args, "--source");
  let imported: Record<string, unknown> | undefined;
  if (sourceFlag) {
    const targetFlag = flag(args, "--target");
    if (!targetFlag) return { exitCode: 1, results: { live: "unverified" }, gaps: ["--source requires --target"] };
    try {
      imported = await importV5(sourceFlag, targetFlag, false) as unknown as Record<string, unknown>;
      dbFlag = targetFlag;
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
    return done(await verifyMarkets(args, transport));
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
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  const conn = { db: raw, path: dbPath, close: () => raw.close() };
  const tables = new Set(conn.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row: any) => String(row.name)));
  const required = ["yahoo_runs", "yahoo_capture_refs", "yahoo_objects", "yahoo_inputs"];
  const missingTables = required.filter((name) => !tables.has(name));
  const results: Record<string, unknown> = { live, ...(imported ? { imported } : {}) };
  const gaps: string[] = [];
  if (missingTables.length) {
    gaps.push(`missing tables: ${missingTables.join(", ")}`);
    conn.close();
    return { exitCode: 1, results, gaps };
  }
  try {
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
    const objectRows = conn.db.prepare("SELECT digest,bytes,kind,root_path FROM yahoo_objects ORDER BY digest").all() as any[];
    let storedBytes = 0;
    let missingFiles = 0;
    let corruptObjects = 0;
    const empty = new Set<string>();
    const leafCounts = new Map<string, number>();
    for (const row of objectRows) {
      const path = objectPath(String(row.root_path), String(row.digest));
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        missingFiles++;
        continue;
      }
      storedBytes += stat.size;
      try {
        const compressed = readFileSync(path);
        const body = gunzipSync(compressed);
        const digest = createHash("sha256").update(body).digest("hex");
        if (digest !== String(row.digest) || body.byteLength !== Number(row.bytes)) {
          corruptObjects++;
        } else {
          if (!body.length) empty.add(String(row.digest));
          const flattened = flattenResponseText(body.toString("utf8"), "application/json");
          leafCounts.set(String(row.digest), flattened.leaves.length);
        }
      } catch {
        corruptObjects++;
      }
    }
    let leafMismatch = 0;
    let evidenceOnly = 0;
    let leaves = 0;
    for (const ref of conn.db.prepare(
      `SELECT r.object_digest,r.leaf_count,c.dataset,c.error,c.http_status
       FROM yahoo_capture_refs r JOIN yahoo_captures c ON c.run_id=r.run_id AND c.id=r.capture_id`
    ).iterate()) {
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
         GROUP BY c.run_id,c.task_key HAVING n > 1
       )`
    ).get() as any).c);
    const dbBytes = statSync(dbPath).size;
    const walBytes = existsSync(dbPath + "-wal") ? statSync(dbPath + "-wal").size : 0;
    const totalBytes = dbBytes + walBytes + storedBytes;
    const maxBytes = args.includes("--live") || flag(args, "--max-bytes") == null ? null : Number(flag(args, "--max-bytes"));
    const baselineBytes = flag(args, "--baseline-bytes") == null ? null : Number(flag(args, "--baseline-bytes"));
    const oversize = (maxBytes != null && Number.isFinite(maxBytes) && totalBytes > maxBytes) ||
      (baselineBytes != null && Number.isFinite(baselineBytes) && totalBytes > Math.floor(baselineBytes * 0.25));
    results.archive = missingCaptureRefs || repeated || missingRefs || missingCaptureMetadata || missingFiles || corruptObjects || leafMismatch ? "failed" : "complete";
    results.space = oversize ? "failed" : "complete";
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
    const warehouseBytes = directoryBytes(dbPath + "-warehouse");
    const stagingBytes = directoryBytes(join(dbPath + "-warehouse", ".staging"));
    results.storedBytes = totalBytes;
    results.dbBytes = dbBytes;
    results.walBytes = walBytes;
    results.objectBytes = storedBytes;
    results.warehouseBytes = warehouseBytes;
    results.stagingBytes = stagingBytes;
    results.totalWithWarehouseBytes = totalBytes + warehouseBytes;
    if (!runs) gaps.push("no yahoo runs");
    if (missingCaptureRefs) gaps.push(`missing capture refs: ${missingCaptureRefs}`);
    if (missingRefs) gaps.push(`missing object refs: ${missingRefs}`);
    if (missingCaptureMetadata) gaps.push(`missing capture metadata: ${missingCaptureMetadata}`);
    if (missingFiles) gaps.push(`missing object files: ${missingFiles}`);
    if (corruptObjects) gaps.push(`corrupt object files: ${corruptObjects}`);
    if (leafMismatch) gaps.push(`leaf count mismatches: ${leafMismatch}`);
    if (repeated) gaps.push(`repeated capture keys with conflicting snapshots: ${repeated}`);
    if (oversize) gaps.push(`archive bytes exceed limit: ${totalBytes}`);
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
    const failed = !runs || missingCaptureRefs > 0 || missingRefs > 0 || missingCaptureMetadata > 0 || missingFiles > 0 || corruptObjects > 0 || leafMismatch > 0 || repeated > 0 || oversize;
    const exitCode = failed || results.packed === "failed" ? 1 : liveExit;
    return done({ exitCode, results, gaps });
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
