import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./database.js";
import { loadSqliteMigrations, applySqliteMigrations } from "./migrations.js";
import { defaultObjectRoot, objectKind, stageObject } from "./yahoo-objects.js";
import { withSqliteTransaction } from "./sqlite.js";
import { flattenResponseText } from "../providers/yahoo-transport.js";

export interface ImportReport {
  files: number;
  captures: number;
  leaves: number;
  sealed: boolean;
  estimatedBytes?: number;
}

function validateSqlite(path: string): void {
  const bytes = readFileSync(path).subarray(0, 16);
  if (bytes.toString("hex") !== "53514c69746520666f726d6174203300") throw new Error("source is not a valid SQLite database");
}

export async function importV5(source: string, target: string, dryRun = false): Promise<ImportReport> {
  const src = resolve(source);
  const dst = resolve(target);
  if (!statSync(src, { throwIfNoEntry: false })?.isFile()) throw new Error(`source is not a file: ${src}`);
  if (resolve(src) === resolve(dst)) throw new Error("source and target must differ");
  if (existsSync(dst) && readdirSync(dst).length) throw new Error(`target directory is not empty: ${dst}`);
  const digestSource = () => {
    const hash = createHash("sha256");
    hash.update(readFileSync(src));
    const wal = src + "-wal";
    if (existsSync(wal)) hash.update(readFileSync(wal));
    return hash.digest("hex");
  };
  const sourceDigest = digestSource();
  if (dryRun) {
    validateSqlite(src);
    const dry = new DatabaseSync(src, { readOnly: true });
    try {
      const captures = Number((dry.prepare("SELECT COUNT(*) c FROM yahoo_captures").get() as any).c);
      const leaves = Number((dry.prepare("SELECT COUNT(*) c FROM yahoo_leaves").get() as any).c);
      const bytes = statSync(src).size + (existsSync(src + "-wal") ? statSync(src + "-wal").size : 0);
      return { files: 0, captures, leaves, sealed: false, estimatedBytes: bytes * 2 };
    } finally {
      dry.close();
    }
  }
  mkdirSync(dst, { recursive: true });
  const staging = mkdtempSync(join(dirname(dst), ".yahoo-import-"));
  const stagingDb = join(staging, basename(src));
  const stagingObjects = join(staging, `${basename(src)}-objects`);
  const finalDb = join(dst, basename(src));
  const finalObjects = join(dst, `${basename(src)}-objects`);
  let published = false;
  try {
    validateSqlite(src);
    copyFileSync(src, stagingDb);
    if (existsSync(src + "-wal")) copyFileSync(src + "-wal", stagingDb + "-wal");
    const all = loadSqliteMigrations();
    const conn = openDatabase(stagingDb);
    try {
      const applied = conn.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((r: any) => String(r.version));
      if (applied.some((v: string) => v >= "0008")) throw new Error("source is not a v5 archive");
      const beforeParse = all.filter((m) => m.version <= "0013_yahoo_objects");
      applySqliteMigrations(conn, beforeParse, { allowV5Upgrade: true });
      const captures = conn.db.prepare("SELECT * FROM yahoo_captures ORDER BY run_id,id").all();
      let leafTotal = 0;
      for (const row of captures) {
        const bodyText = String(row.body_text ?? "");
        if (bodyText === "" && Number(row.byte_length) > 0) {
          throw new Error(`source capture body is missing: ${row.run_id}/${row.id}`);
        }
        const capture = {
          id: String(row.id),
          taskKey: String(row.task_key),
          dataset: String(row.dataset),
          scopeKey: String(row.scope_key),
          variant: String(row.variant),
          method: row.method === "POST" ? "POST" as const : "GET" as const,
          host: String(row.host),
          path: String(row.path),
          query: JSON.parse(String(row.query_json ?? "{}")),
          body: row.request_body ?? null,
          fetchedAt: String(row.fetched_at),
          status: Number(row.http_status),
          contentType: String(row.content_type ?? ""),
          byteLength: Number(row.byte_length),
          digest: String(row.digest),
          bodyText,
          redactedPaths: JSON.parse(String(row.redacted_paths_json ?? "[]")),
          leaves: [],
          dynamic: Number(row.dynamic) !== 0,
          error: row.error == null ? null : String(row.error),
        };
        const ref = await stageObject(stagingObjects, capture as any);
        const leafCount = Number((conn.db.prepare(
          "SELECT COUNT(*) c FROM yahoo_leaves WHERE run_id = ? AND capture_id = ?"
        ).get(row.run_id, row.id) as any).c);
        if (bodyText) {
          const rebuiltLeaves = flattenResponseText(bodyText, String(row.content_type ?? "")).leaves.length;
          if (rebuiltLeaves !== leafCount) {
            throw new Error(`source capture leaf count mismatch: ${row.run_id}/${row.id}`);
          }
        } else if (leafCount !== 0) {
          throw new Error(`source capture body missing for leaves: ${row.run_id}/${row.id}`);
        }
        leafTotal += leafCount;
        const nextSeq = Number((conn.db.prepare(
          "SELECT COALESCE(MAX(commit_index),0)+1 seq FROM yahoo_capture_refs WHERE run_id = ?"
        ).get(row.run_id) as any).seq);
        withSqliteTransaction(conn.db, () => {
          conn.db.prepare(
            `INSERT OR REPLACE INTO yahoo_objects(digest,bytes,kind,root_path,created_at)
             VALUES (?,?,?,?,?)`
          ).run(ref.digest, ref.bytes, objectKind(capture as any), finalObjects, new Date().toISOString());
          conn.db.prepare(
            `INSERT OR REPLACE INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at)
             VALUES (?,?,?,?,?,?)`
          ).run(row.run_id, row.id, ref.digest, leafCount, nextSeq, new Date().toISOString());
          conn.db.prepare("UPDATE yahoo_captures SET body_text = '' WHERE run_id = ? AND id = ?").run(row.run_id, row.id);
        });
      }
      const remaining = all.filter((m) => m.version >= "0014_retire_yahoo_leaves");
      applySqliteMigrations(conn, remaining, { allowV5Upgrade: true });
      conn.db.prepare("UPDATE yahoo_runs SET status='cancelled', finished_at=COALESCE(finished_at, CURRENT_TIMESTAMP) WHERE status IN ('running','paused','partial')").run();
      conn.db.prepare("UPDATE yahoo_tasks SET status='unprobed' WHERE status IN ('running','pending')").run();
      const foreignKeyErrors = conn.db.prepare("PRAGMA foreign_key_check").all();
      if (foreignKeyErrors.length) throw new Error("imported archive failed foreign_key_check");
      const integrity = conn.db.prepare("PRAGMA integrity_check").get() as any;
      if (String(Object.values(integrity)[0]) !== "ok") throw new Error("imported archive failed integrity_check");
      conn.db.exec("VACUUM");
      conn.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const files = 1 + Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_objects").get() as any).c);
      const capturesCount = Number((conn.db.prepare("SELECT COUNT(*) c FROM yahoo_captures").get() as any).c);
      const sealed = !conn.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='yahoo_leaves'").get();
      conn.close();
      if (digestSource() !== sourceDigest) throw new Error("source archive changed during import");
      renameSync(stagingDb, finalDb);
      if (existsSync(stagingObjects)) renameSync(stagingObjects, finalObjects);
      published = true;
      return { files, captures: capturesCount, leaves: leafTotal, sealed };
    } finally {
      try { conn.close(); } catch { /* already closed */ }
    }
  } finally {
    if (!published) {
      rmSync(staging, { recursive: true, force: true });
      try { if (!readdirSync(dst).length) rmSync(dst, { recursive: true, force: true }); } catch { /* best effort */ }
    } else {
      rmSync(staging, { recursive: true, force: true });
    }
  }
}
