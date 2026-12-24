import { openDatabase } from "../src/storage/database.js";
import { statSync } from "node:fs";
import { resolve } from "node:path";

export interface VerifyResult {
  exitCode: number;
  results: Record<string, string>;
  gaps: string[];
}

export async function verifyV6(args: string[]): Promise<VerifyResult> {
  const dbFlag = args.indexOf("--db");
  const dbPath = dbFlag >= 0 ? args[dbFlag + 1] : undefined;
  if (!dbPath) return { exitCode: 1, results: {}, gaps: ["missing --db"] };
  if (!statSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    return { exitCode: 1, results: {}, gaps: [`missing database: ${dbPath}`] };
  }
  const conn = openDatabase(dbPath);
  const tables = new Set(conn.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row: any) => String(row.name)));
  const required = ["yahoo_runs", "yahoo_capture_refs", "yahoo_objects", "yahoo_inputs"];
  const missing = required.filter((name) => !tables.has(name));
  const results: Record<string, string> = {};
  const gaps: string[] = [];
  if (missing.length) {
    gaps.push(`missing tables: ${missing.join(", ")}`);
    conn.close();
    return { exitCode: 1, results, gaps };
  }
  const runs = Number(conn.db.prepare("SELECT COUNT(*) c FROM yahoo_runs").get().c);
  const captures = Number(conn.db.prepare("SELECT COUNT(*) c FROM yahoo_captures").get().c);
  const objects = Number(conn.db.prepare("SELECT COUNT(*) c FROM yahoo_objects").get().c);
  const refs = Number(conn.db.prepare("SELECT COUNT(*) c FROM yahoo_capture_refs").get().c);
  const missingObjects = Number(
    conn.db.prepare(
      `SELECT COUNT(*) c FROM yahoo_capture_refs r
       LEFT JOIN yahoo_objects o ON o.digest = r.object_digest
       WHERE o.digest IS NULL`
    ).get().c
  );
  results.archive = missingObjects ? "failed" : "complete";
  results.captures = String(captures);
  results.objects = String(objects);
  results.refs = String(refs);
  if (!runs) gaps.push("no yahoo runs");
  if (missingObjects) gaps.push(`missing objects: ${missingObjects}`);
  conn.close();
  return { exitCode: missingObjects ? 1 : 0, results, gaps };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const result = await verifyV6(process.argv.slice(2));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.exitCode;
}
