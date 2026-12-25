import { createHash } from "node:crypto";
import {
  closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync,
  renameSync, rmSync, statfsSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { openDatabase } from "./database.js";
import { loadSqliteMigrations, applySqliteMigrations } from "./migrations.js";
import { stageObject } from "./yahoo-objects.js";
import { withSqliteTransaction } from "./sqlite.js";
import { flattenResponseText } from "../providers/yahoo-transport.js";

export interface ImportReport {
  files: number;
  captures: number;
  leaves: number;
  sealed: boolean;
  estimatedBytes?: number;
}

// Never open SQLite on the original, even read-only connections can create WAL sidecars.
function sourceStamp(path: string): string {
  return ["", "-wal", "-journal"].map((suffix) => {
    const stat = statSync(path + suffix, { bigint: true, throwIfNoEntry: false });
    if (suffix === "-journal" && stat?.size) throw new Error("source has a rollback journal");
    return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
  }).join(",");
}

// SQLite can silently stop replay at the first damaged frame. Check the
// recovered prefix on the private copy. A recycled WAL can still have older
// frames past the end, distinguished by their previous header salts.
function checkWal(db: DatabaseSync, path: string): void {
  const size = statSync(path, { throwIfNoEntry: false })?.size;
  if (!size) return;
  const frameSize = Number(db.prepare("PRAGMA page_size").get()!.page_size) + 24;
  if (size < 32 || (size - 32) % frameSize !== 0) throw new Error("truncated source WAL");
  const frames = Number(db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get()!.log);
  if (frames < 0 || (frames === 0 && size > 32)) throw new Error("unreadable source WAL");
  const next = 32 + frames * frameSize;
  if (next >= size) return;
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(8);
    const frame = Buffer.alloc(8);
    if (readSync(fd, header, 0, 8, 16) !== 8 || readSync(fd, frame, 0, 8, next + 8) !== 8 || header.equals(frame)) {
      throw new Error("incomplete source WAL replay");
    }
  } finally {
    closeSync(fd);
  }
}

function checkDatabase(db: DatabaseSync): void {
  if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()) throw new Error("archive failed SQLite integrity or foreign key check");
}

function verifyLeaves(db: DatabaseSync, row: Record<string, SQLOutputValue>): number {
  const body = String(row.body_text);
  const id = `${row.run_id}/${row.id}`;
  const stripped = !body && (row.dataset === "discovery-page" || row.dataset === "discovery-asset");
  const failure = !body && row.error != null && row.http_status === 0;
  if (!stripped) {
    if (Buffer.byteLength(body) !== row.byte_length) throw new Error(`source capture byte length mismatch: ${id}`);
    const digest = createHash("sha256").update(body).digest("hex");
    const errorDigest = failure && createHash("sha256").update(`ERROR:${row.error}`).digest("hex");
    if (digest !== row.digest && errorDigest !== row.digest) throw new Error(`source capture digest mismatch: ${id}`);
  }
  const leaves = stripped || failure ? [] : flattenResponseText(body, String(row.content_type ?? "")).leaves;
  const expected = new Map(leaves.map((leaf) => [leaf.pointer, leaf]));
  const stored = db.prepare("SELECT * FROM yahoo_leaves WHERE run_id=? AND capture_id=?");
  for (const item of stored.iterate(row.run_id, row.id)) {
    const pointer = String(item.pointer);
    const leaf = expected.get(pointer);
    if (!leaf || leaf.type !== item.value_type || leaf.text !== item.value_text ||
        item.task_key !== row.task_key || item.dataset !== row.dataset ||
        item.scope_key !== row.scope_key || item.variant !== row.variant) {
      throw new Error(`source capture leaf mismatch: ${id} ${pointer}`);
    }
    expected.delete(pointer);
  }
  if (expected.size) throw new Error(`source capture leaf missing: ${id}`);
  return leaves.length;
}

export async function importV5(source: string, target: string, dryRun = false): Promise<ImportReport> {
  const src = resolve(source);
  const dst = resolve(target);
  const stat = statSync(src, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw new Error(`source is not a SQLite file: ${src}`);
  if (src === dst) throw new Error("source and target must differ");
  if (existsSync(dst) && readdirSync(dst).length) throw new Error(`target directory is not empty: ${dst}`);
  const before = sourceStamp(src);
  const bytes = stat.size + (statSync(src + "-wal", { throwIfNoEntry: false })?.size ?? 0);
  const parent = dryRun ? tmpdir() : dirname(dst);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".yahoo-import-"));
  const stagingDb = join(staging, basename(src));
  const finalObjects = join(dst, basename(src) + "-objects");
  const assertStable = () => {
    if (sourceStamp(src) !== before) throw new Error("source archive changed during import");
  };
  try {
    copyFileSync(src, stagingDb);
    if (existsSync(src + "-wal")) copyFileSync(src + "-wal", stagingDb + "-wal");
    assertStable();
    const all = loadSqliteMigrations();
    const conn = openDatabase(stagingDb);
    const db = conn.db;
    let report: ImportReport;
    try {
      checkWal(db, stagingDb + "-wal");
      const applied = db.prepare("SELECT version,checksum FROM schema_migrations ORDER BY version").all();
      if (applied.length !== 7 || applied.some((r, i) => r.version !== all[i].version || r.checksum !== all[i].checksum)) {
        throw new Error("source is not a v5 archive with valid 0001–0007 migration checksums");
      }
      checkDatabase(db);
      const stats = db.prepare("SELECT COUNT(*) n, SUM(length(CAST(body_text AS BLOB))) bytes FROM yahoo_captures").get()!;
      const captures = Number(stats.n);
      const leaves = Number(db.prepare("SELECT COUNT(*) n FROM yahoo_leaves").get()!.n);
      // Allow for the private snapshot, migration WAL, VACUUM and uncompressed objects.
      const estimatedBytes = 3 * bytes + Number(stats.bytes) + captures * 4096;
      if (dryRun) {
        assertStable();
        return { files: 0, captures, leaves, sealed: false, estimatedBytes };
      }
      const space = statfsSync(staging);
      if (space.bavail * space.bsize < estimatedBytes - bytes) throw new Error("insufficient space for offline import");
      const cut = all.findIndex((m) => m.version === "0014_retire_yahoo_leaves");
      if (cut < 0) throw new Error("missing leaf retirement migration");
      applySqliteMigrations(conn, all.slice(0, cut), { allowV5Upgrade: true });
      const keys = db.prepare("SELECT run_id,id FROM yahoo_captures ORDER BY run_id,fetched_at,id").all();
      const getCapture = db.prepare("SELECT * FROM yahoo_captures WHERE run_id=? AND id=?");
      let verified = 0;
      let seq = 0;
      let runId: SQLOutputValue = null;
      for (const key of keys) {
        const row = getCapture.get(key.run_id, key.id)!;
        if (row.run_id !== runId) {
          seq = 0;
          runId = row.run_id;
        }
        const count = verifyLeaves(db, row);
        verified += count;
        const ref = await stageObject(stagingDb + "-objects", {
          dataset: String(row.dataset), bodyText: String(row.body_text), status: Number(row.http_status),
        });
        withSqliteTransaction(db, () => {
          db.prepare(`INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at)
            VALUES (?,?,?,?,?) ON CONFLICT(digest) DO NOTHING`)
            .run(ref.digest, ref.bytes, ref.kind, finalObjects, row.fetched_at);
          db.prepare(`INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at)
            VALUES (?,?,?,?,?,?)`).run(row.run_id, row.id, ref.digest, count, ++seq, row.fetched_at);
        });
      }
      if (verified !== leaves || keys.length !== captures) throw new Error("source capture or leaf count mismatch");
      db.exec("UPDATE yahoo_captures SET body_text=''");
      applySqliteMigrations(conn, all.slice(cut), { allowV5Upgrade: true });
      // Keep historical outcomes, but prevent acquireYahooRun from restarting a v5 queue.
      db.exec(`
        UPDATE yahoo_runs SET work_snapshot='v5-sealed:' || id, owner_pid=NULL, owner_token=NULL, owner_start_ticks=NULL;
        UPDATE yahoo_tasks SET status='unprobed' WHERE status IN ('running','pending','paused');
        CREATE TRIGGER yahoo_sealed_v5_runs BEFORE UPDATE OF owner_token ON yahoo_runs
          WHEN OLD.work_snapshot='v5-sealed:' || OLD.id AND NEW.owner_token IS NOT NULL
          BEGIN SELECT RAISE(ABORT,'v5 run is sealed'); END;
        VACUUM;
        PRAGMA wal_checkpoint(TRUNCATE);
      `);
      checkDatabase(db);
      const files = 1 + Number(db.prepare("SELECT COUNT(*) n FROM yahoo_objects").get()!.n);
      report = { files, captures, leaves, sealed: true };
    } finally {
      conn.close();
    }
    assertStable();
    renameSync(staging, dst);
    return report;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
