import { openDatabase } from "../src/storage/database.js";
import { statSync } from "node:fs";

export interface VerifyResult {
  exitCode: number;
  results: Record<string, unknown>;
  gaps: string[];
}

export async function verifyV6(args: string[]): Promise<VerifyResult> {
  const dbFlag = args.indexOf("--db");
  const dbPath = dbFlag >= 0 ? args[dbFlag + 1] : undefined;
  const live = args.includes("--live") ? "unverified" : "unverified";
  if (!dbPath) return { exitCode: 1, results: { live }, gaps: ["missing --db"] };
  if (!statSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    return { exitCode: 1, results: { live }, gaps: [`missing database: ${dbPath}`] };
  }
  const conn = openDatabase(dbPath);
  const tables = new Set(conn.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row: any) => String(row.name)));
  const required = ["yahoo_runs", "yahoo_capture_refs", "yahoo_objects", "yahoo_inputs"];
  const missing = required.filter((name) => !tables.has(name));
  const results: Record<string, unknown> = { live };
  const gaps: string[] = [];
  if (missing.length) {
    gaps.push(`missing tables: ${missing.join(", ")}`);
    conn.close();
    return { exitCode: 1, results, gaps };
  }
  const runs = Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_runs").get() as any).c);
  const captures = Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_captures").get() as any).c);
  const objects = Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_objects").get() as any).c);
  const refs = Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_capture_refs").get() as any).c);
  const missingObjects = Number(
    (conn.db.prepare(
      `SELECT COUNT(*) c FROM yahoo_capture_refs r
       LEFT JOIN yahoo_objects o ON o.digest = r.object_digest
       WHERE o.digest IS NULL`
    ).get() as any).c
  );
  const repeated = Number((conn.db.prepare(
    `SELECT COUNT(*) c FROM (
       SELECT dataset,scope_key,variant,COUNT(*) n FROM yahoo_captures
       GROUP BY dataset,scope_key,variant HAVING n > 1
     )`
  ).get() as any).c);
  const archivedBytes = Number((conn.db.prepare(
    "SELECT COALESCE(SUM(bytes),0) n FROM yahoo_objects"
  ).get() as any).n);
  const maxFlag = args.indexOf("--max-bytes");
  const maxBytes = maxFlag >= 0 ? Number(args[maxFlag + 1]) : null;
  const oversize = maxBytes != null && Number.isFinite(maxBytes) && archivedBytes > maxBytes;
  results.archive = missingObjects || oversize ? "failed" : "complete";
  results.captures = String(captures);
  results.objects = String(objects);
  results.refs = String(refs);
  results.rankComplete = repeated === 0;
  results.space = oversize ? "failed" : "complete";
  if (!runs) gaps.push("no yahoo runs");
  if (missingObjects) gaps.push(`missing objects: ${missingObjects}`);
  if (oversize) gaps.push(`archive bytes exceed limit: ${archivedBytes} > ${maxBytes}`);
  conn.close();
  const exitCode = missingObjects || oversize ? 1 : 0;
  return { exitCode, results, gaps };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const result = await verifyV6(process.argv.slice(2));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.exitCode;
}
