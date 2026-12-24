import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { flattenResponseText, YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { probe } from "../src/services/yahoo-command.js";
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

export async function verifyV6(args: string[]): Promise<VerifyResult> {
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
  let dbPath = dbFlag;
  if (dbFlag && statSync(dbFlag, { throwIfNoEntry: false })?.isDirectory()) {
    const databases = readdirSync(dbFlag, { recursive: true })
      .map(String)
      .filter((name) => name.endsWith(".db") || name.endsWith(".sqlite"));
    dbPath = databases.length === 1 ? join(resolve(dbFlag), databases[0]) : join(resolve(dbFlag), "stocks.db");
  }
  let live = "unverified";
  let liveProbe: Record<string, unknown> | undefined;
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
    const objectRows = conn.db.prepare("SELECT digest,bytes,kind,root_path FROM yahoo_objects ORDER BY digest").all() as any[];
    let storedBytes = 0;
    let missingFiles = 0;
    let corruptObjects = 0;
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
          const flattened = flattenResponseText(body.toString("utf8"), "application/json");
          leafCounts.set(String(row.digest), flattened.leaves.length);
        }
      } catch {
        corruptObjects++;
      }
    }
    let leafMismatch = 0;
    for (const ref of conn.db.prepare("SELECT run_id,capture_id,object_digest,leaf_count FROM yahoo_capture_refs").all() as any[]) {
      const actualLeaves = leafCounts.get(String(ref.object_digest));
      if (actualLeaves === undefined) continue;
      if (actualLeaves !== Number(ref.leaf_count)) leafMismatch++;
    }
    const repeated = Number((conn.db.prepare(
      `SELECT COUNT(*) c FROM (
         SELECT dataset,scope_key,variant,COUNT(DISTINCT object_digest) n
         FROM yahoo_capture_refs r JOIN yahoo_captures c ON c.run_id=r.run_id AND c.id=r.capture_id
         GROUP BY dataset,scope_key,variant HAVING n > 1
       )`
    ).get() as any).c);
    const dbBytes = statSync(dbPath).size;
    const walBytes = existsSync(dbPath + "-wal") ? statSync(dbPath + "-wal").size : 0;
    const totalBytes = dbBytes + walBytes + storedBytes;
    const maxBytes = flag(args, "--max-bytes") == null ? null : Number(flag(args, "--max-bytes"));
    const baselineBytes = flag(args, "--baseline-bytes") == null ? null : Number(flag(args, "--baseline-bytes"));
    const oversize = (maxBytes != null && Number.isFinite(maxBytes) && totalBytes > maxBytes) ||
      (baselineBytes != null && Number.isFinite(baselineBytes) && totalBytes > Math.floor(baselineBytes * 0.25));
    results.archive = missingRefs || missingCaptureMetadata || missingFiles || corruptObjects || leafMismatch ? "failed" : "complete";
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
    results.rankComplete = repeated === 0;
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
    if (missingRefs) gaps.push(`missing object refs: ${missingRefs}`);
    if (missingCaptureMetadata) gaps.push(`missing capture metadata: ${missingCaptureMetadata}`);
    if (missingFiles) gaps.push(`missing object files: ${missingFiles}`);
    if (corruptObjects) gaps.push(`corrupt object files: ${corruptObjects}`);
    if (leafMismatch) gaps.push(`leaf count mismatches: ${leafMismatch}`);
    if (repeated) gaps.push(`repeated capture keys with conflicting snapshots: ${repeated}`);
    if (oversize) gaps.push(`archive bytes exceed limit: ${totalBytes}`);
    const output = flag(args, "--output");
    let liveExit = 0;
    if (args.includes("--live")) {
      const maxRequests = Number(flag(args, "--max-requests") ?? 0);
      const maxBytes = Number(flag(args, "--max-bytes") ?? 0);
      if (!Number.isInteger(maxRequests) || maxRequests < 2 || !Number.isInteger(maxBytes) || maxBytes < 1) {
        live = "unverified";
        gaps.push("live probe requires --max-requests >= 2 and --max-bytes >= 1");
        liveExit = 2;
      } else {
        const probeResult = await probe("US", { transport: new YahooCaptureTransport(), maxRequests, maxBytes });
        live = probeResult.status;
        liveProbe = probeResult as unknown as Record<string, unknown>;
        if (probeResult.status === "failed") liveExit = 1;
        else if (probeResult.status !== "complete") liveExit = 2;
        gaps.push(...probeResult.diagnostics.map((item) => `live: ${item}`));
      }
    }
    results.live = live;
    if (liveProbe) results.liveProbe = liveProbe;
    const failed = !runs || missingRefs > 0 || missingCaptureMetadata > 0 || missingFiles > 0 || corruptObjects > 0 || leafMismatch > 0 || repeated > 0 || oversize;
    const exitCode = failed ? 1 : liveExit;
    const result: VerifyResult = { exitCode, results, gaps };
    if (output) writeFileSync(resolve(output), JSON.stringify(result, null, 2) + "\n", "utf8");
    return result;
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
