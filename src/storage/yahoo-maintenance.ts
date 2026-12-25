import {
  closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { validJobId, type WarehouseManifest } from "../quant/warehouse.js";
import { OBJECT_OWNER, assertCaptureReference, assertObjectOwner, fileIdentity, objectOwner, objectPath, readVerifiedObject, writeObjectOwner } from "./yahoo-objects.js";

interface BackupFile {
  path: string;
  bytes: number;
  digest: string;
}

interface BackupManifest {
  version: 1;
  digest: string;
  files: BackupFile[];
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

function member(root: string, name: string): string {
  if (!name || isAbsolute(name) || name.includes("\\") || name.split("/").some((s) => !s || s === "." || s === "..")) {
    throw new Error(`invalid backup or partition path: ${name}`);
  }
  const path = resolve(root, name);
  if (!inside(root, path)) throw new Error("file path escapes directory");
  return path;
}

function isSqlite(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(16);
    return readSync(fd, header) === 16 && header.toString() === "SQLite format 3\0";
  } finally {
    closeSync(fd);
  }
}

function databasesIn(root: string, files: string[]): string[] {
  return files.filter((name) => {
    if (/-(wal|shm|journal)$/.test(name)) return false;
    if (isSqlite(member(root, name))) return true;
    if (/\.(db|sqlite3?)$/i.test(name)) throw new Error(`invalid SQLite header: ${name}`);
    return false;
  });
}

function describe(root: string, rel: string): BackupFile {
  const fd = openSync(member(root, rel), "r");
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (let n; (n = readSync(fd, buffer)) > 0;) {
      hash.update(buffer.subarray(0, n));
      bytes += n;
    }
    return { path: rel, bytes, digest: hash.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

function digestFiles(files: BackupFile[]): string {
  return createHash("sha256")
    .update([...files].sort((a, b) => a.path.localeCompare(b.path)).map((file) => `${file.path}:${file.bytes}:${file.digest}`).join("\n"))
    .digest("hex");
}

function listFiles(root: string, rejectLinks = false): string[] {
  const result: string[] = [];
  for (const item of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (rejectLinks && item.isSymbolicLink()) throw new Error("unsafe backup symlink: " + item.name);
    if (!item.isFile()) continue;
    const rel = relative(root, join(item.parentPath, item.name)).split(sep).join("/");
    if (rel !== "manifest.json") result.push(rel);
  }
  return result.sort();
}

function has(db: DatabaseSync, name: string, type: "table" | "view" = "table"): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type=? AND name=?").get(type, name);
}

function copy(source: string, target: string): void {
  if (!lstatSync(source).isFile() || realpathSync(source) !== resolve(source)) throw new Error(`unsafe backup file: ${source}`);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target, constants.COPYFILE_EXCL);
}

function checkWarehouse(db: DatabaseSync, generation: string, root: string, manifest: WarehouseManifest): void {
  const files = db.prepare("SELECT * FROM yahoo_generation_files WHERE generation_id=?").all(generation);
  const byPath = new Map(files.map((file) => [file.relative_path, file]));
  if (files.length !== manifest.partitions.length) throw new Error("warehouse partition count mismatch");
  const lines = [];
  for (const part of manifest.partitions) {
    const file = byPath.get(part.relativePath);
    if (!file || file.dataset !== part.dataset || file.market !== part.market || file.period !== part.period ||
        file.row_count !== part.rows || file.file_bytes !== part.bytes || file.digest !== part.digest ||
        file.format !== part.format || file.schema_json !== part.schema) {
      throw new Error(`warehouse partition metadata mismatch: ${part.relativePath}`);
    }
    byPath.delete(part.relativePath);
    const actual = describe(root, part.relativePath);
    if (actual.bytes !== part.bytes || actual.digest !== part.digest) throw new Error(`warehouse partition digest mismatch: ${part.relativePath}`);
    lines.push(`${part.dataset}/${part.market}/${part.period}:${part.digest}`);
  }
  if (createHash("sha256").update(lines.sort().join("\n")).digest("hex") !== manifest.digest) {
    throw new Error("warehouse manifest digest mismatch");
  }
}

// During backup, resolve references from the frozen DB only. During restore, use
// only verified files already copied into staging, never open a source absolute path.
function relocate(staging: string, rel: string, operation:
  | { backup: true; source: string; copied: Set<string>; generationPrefixes: string[] }
  | { backup: false; destination: string; files: string[] }
): void {
  const db = new DatabaseSync(member(staging, rel));
  function assetRoot(old: string, portable: string, suffix: string): string {
    if (operation.backup) return portable;
    if (!isAbsolute(old)) return old;
    // Older v1 snapshots recorded absolute roots. Recover only an unambiguous
    // match inside the verified backup, or reject an incomplete legacy backup.
    const matches = operation.files.filter((name) => name.endsWith("/" + suffix) &&
      join(old, suffix).endsWith(sep + name.split("/").join(sep)));
    if (matches.length !== 1) throw new Error(`missing or ambiguous legacy backup file: ${suffix}`);
    return matches[0].slice(0, -suffix.length - 1);
  }
  function include(source: string, target: string): void {
    if (operation.backup) {
      copy(source, target);
      operation.copied.add(source);
    }
  }
  try {
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("invalid SQLite snapshot");
    }
    if (has(db, "yahoo_objects")) {
      if (has(db, "yahoo_captures")) {
        if (db.prepare(`SELECT 1 FROM yahoo_capture_refs r LEFT JOIN yahoo_captures c
          ON c.run_id=r.run_id AND c.id=r.capture_id WHERE c.id IS NULL LIMIT 1`).get()) {
          throw new Error("missing Yahoo capture metadata");
        }
        for (const row of db.prepare("SELECT run_id,id FROM yahoo_captures").iterate()) {
          assertCaptureReference(db, String(row.run_id), String(row.id));
        }
      }
      if (has(db, "yahoo_input_objects") && db.prepare(`SELECT 1 FROM yahoo_input_objects i
        LEFT JOIN yahoo_capture_refs r ON r.run_id=i.run_id AND r.capture_id=i.capture_id
        LEFT JOIN yahoo_captures c ON c.run_id=i.run_id AND c.id=i.capture_id
        WHERE r.object_digest IS NOT i.digest OR r.commit_index IS NOT i.seq OR c.dataset IS NOT i.dataset LIMIT 1`).get()) {
        throw new Error("frozen input has a missing or mismatched Yahoo capture reference");
      }
      const update = db.prepare("UPDATE yahoo_objects SET root_path=? WHERE digest=?");
      const checkedRoots = new Set<string>();
      let bound = false;
      for (const row of db.prepare("SELECT digest,bytes,root_path FROM yahoo_objects").all()) {
        const digest = String(row.digest);
        const old = String(row.root_path);
        const name = assetRoot(old, rel + "-objects", `objects/${digest}.gz`);
        const root = member(staging, name);
        if (operation.backup) {
          if (!checkedRoots.has(old)) {
            assertObjectOwner(db, old, operation.source);
            checkedRoots.add(old);
          }
          include(objectPath(old, digest), objectPath(root, digest));
        }
        readVerifiedObject(root, digest, Number(row.bytes));
        if (!operation.backup && !bound && name === rel + "-objects" && has(db, "yahoo_library")) {
          writeObjectOwner(join(root, "objects"), member(staging, rel), db);
          bound = true;
        }
        update.run(operation.backup ? name : member(operation.destination, name), digest);
      }
    }
    const generations = rel + "-warehouse/generations/";
    if (has(db, "yahoo_warehouse_manifests")) {
      // A directory rename precedes the SQLite commit. Only the frozen
      // manifests below can authorize files under the default warehouse.
      if (operation.backup) operation.generationPrefixes.push(generations);
      if (db.prepare(`SELECT 1 FROM yahoo_generation_files f LEFT JOIN yahoo_warehouse_manifests m
        USING(generation_id) WHERE m.generation_id IS NULL LIMIT 1`).get()) throw new Error("missing warehouse manifest");
      if (db.prepare(`SELECT 1 FROM yahoo_generation_jobs j LEFT JOIN yahoo_warehouse_manifests m
        ON m.generation_id=j.job_id WHERE j.state='committed' AND m.generation_id IS NULL LIMIT 1`).get()) {
        throw new Error("missing warehouse manifest for committed job");
      }
      const rows = db.prepare(`SELECT m.*,g.through FROM yahoo_warehouse_manifests m
        JOIN yahoo_generations g ON g.id=m.generation_id`).all();
      for (const row of rows) {
        const id = String(row.generation_id);
        const old = String(row.root_path);
        const name = assetRoot(old, generations + id, "manifest.json");
        const root = member(staging, name);
        const manifest: WarehouseManifest = JSON.parse(String(row.manifest_json));
        const path = join(root, "manifest.json");
        if (operation.backup) {
          if (resolve(String(row.manifest_path)) !== join(old, "manifest.json")) throw new Error("invalid warehouse manifest path");
          include(String(row.manifest_path), path);
          for (const part of manifest.partitions) include(member(old, part.relativePath), member(root, part.relativePath));
        }
        if (manifest.id !== id || manifest.inputId !== row.input_id || manifest.through !== row.through ||
            manifest.digest !== row.manifest_digest || manifest.rootPath !== old ||
            !isDeepStrictEqual(manifest, JSON.parse(readFileSync(path, "utf8")))) {
          throw new Error(`warehouse manifest mismatch: ${id}`);
        }
        checkWarehouse(db, id, root, manifest);
        manifest.rootPath = operation.backup ? name : member(operation.destination, name);
        writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n", { flush: true });
        db.prepare(`UPDATE yahoo_warehouse_manifests SET root_path=?,manifest_path=?,manifest_json=?
          WHERE generation_id=?`).run(manifest.rootPath, join(manifest.rootPath, "manifest.json"), JSON.stringify(manifest), id);
      }
    }
    if (!operation.backup) {
      // Source processes cannot release these pins or finish unpublished files
      // in the restored library. Failed jobs can be retried with the same ID.
      if (has(db, "yahoo_work_claims")) {
        db.prepare("UPDATE yahoo_work_claims SET released_at=? WHERE released_at IS NULL").run(Date.now());
      }
      // Run ownership predates the work claims table (0005 vs 0009).
      if (db.prepare("SELECT 1 FROM pragma_table_info('yahoo_runs') WHERE name='owner_pid'").get()) {
        db.exec("UPDATE yahoo_runs SET owner_pid=NULL,owner_start_ticks=NULL,owner_token=NULL WHERE owner_pid IS NOT NULL");
      }
      if (has(db, "yahoo_generation_leases")) {
        db.exec("UPDATE yahoo_generation_leases SET expires_at_ms=0 WHERE expires_at_ms>0");
      }
      if (has(db, "yahoo_generation_readers")) {
        db.exec("UPDATE yahoo_generation_readers SET released_at=CURRENT_TIMESTAMP WHERE released_at IS NULL");
      }
      if (has(db, "yahoo_generation_jobs")) {
        const interrupted = db.prepare(`UPDATE yahoo_generation_jobs SET state='failed'
          WHERE state='staging' AND NOT EXISTS (SELECT 1 FROM yahoo_generations WHERE id=job_id)
          RETURNING job_id`).all();
        // Older v1 backups included renamed but unpublished partitions. Drop
        // only their verified copy in the private restore tree, never a live path.
        for (const { job_id } of interrupted) {
          if (typeof job_id !== "string" || !validJobId(job_id)) continue;
          const orphan = member(staging, generations + job_id);
          if (lstatSync(orphan, { throwIfNoEntry: false })?.isDirectory()) rmSync(orphan, { recursive: true });
        }
      }
    }
    db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

function publish(source: string, target: string, build: (staging: string) => void): void {
  let ancestor = target;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const canonical = resolve(realpathSync(ancestor), relative(ancestor, target));
  if (canonical === source || inside(source, canonical)) throw new Error("target must be outside the source root");
  if (existsSync(target) && readdirSync(target).length) throw new Error(`target is not empty: ${target}`);
  mkdirSync(dirname(target), { recursive: true });
  const staging = mkdtempSync(join(dirname(target), ".yahoo-archive-"));
  try {
    build(staging);
    renameSync(staging, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function backup(root: string, target: string): Promise<string> {
  const src = realpathSync(root);
  let digest = "";
  // Object ownership is local to the physical files. Rebind on restore.
  const files = listFiles(src, true).filter((name) => !name.split("/").includes(".staging") &&
    basename(name) !== OBJECT_OWNER && !/\.tmp(-|$)/.test(basename(name)));
  publish(src, resolve(target), (staging) => {
    const copied = new Set<string>();
    const generationPrefixes: string[] = [];
    const databases = databasesIn(src, files);
    if (!databases.length) throw new Error("backup source contains no SQLite database");

    for (const rel of databases) {
      const source = member(src, rel);
      const dest = member(staging, rel);
      mkdirSync(dirname(dest), { recursive: true });
      const db = new DatabaseSync(source, { readOnly: true });
      try {
        db.prepare("VACUUM INTO ?").run(dest);
      } finally {
        db.close();
      }
      for (const suffix of ["", "-wal", "-shm", "-journal"]) copied.add(source + suffix);
      relocate(staging, rel, { backup: true, source, copied, generationPrefixes });
    }
    for (const rel of files) {
      if (generationPrefixes.some((prefix) => rel.startsWith(prefix))) continue;
      const source = member(src, rel);
      if (!copied.has(source)) copy(source, member(staging, rel));
    }
    const entries = listFiles(staging).map((rel) => describe(staging, rel));
    digest = digestFiles(entries);
    const manifest: BackupManifest = { version: 1, digest, files: entries };
    writeFileSync(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flush: true });
  });
  return digest;
}

export async function restore(backupDir: string, target: string): Promise<void> {
  const src = realpathSync(backupDir);
  const dst = resolve(target);
  const manifest: BackupManifest = JSON.parse(readFileSync(join(src, "manifest.json"), "utf8"));
  if (manifest?.version !== 1 || !Array.isArray(manifest.files) || digestFiles(manifest.files) !== manifest.digest) {
    throw new Error("backup manifest digest mismatch");
  }
  publish(src, dst, (staging) => {
    for (const file of manifest.files) {
      copy(member(src, file.path), member(staging, file.path));
      const actual = describe(staging, file.path);
      if (actual.bytes !== file.bytes || actual.digest !== file.digest) throw new Error(`backup file size or digest mismatch: ${file.path}`);
    }
    const files = manifest.files.map((file) => file.path);
    const databases = databasesIn(staging, files);
    if (!databases.length) throw new Error("backup manifest contains no SQLite database");
    for (const rel of databases) {
      relocate(staging, rel, { backup: false, destination: dst, files });
    }
  });
}

export async function sweep(root: string, nowMs: number): Promise<string[]> {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const src = realpathSync(root);
  if (existsSync(join(src, "manifest.json"))) return [];
  const cutoff = nowMs - 24 * 60 * 60 * 1000;
  const files = listFiles(src);
  // Only a worker's own manifest can be considered for collection. A nested
  // backup (even inside staging) must still protect its entire subtree.
  const protectedRoots = new Set(files.filter((name) => {
    if (!name.endsWith("/manifest.json")) return false;
    const dir = dirname(name);
    if (basename(dirname(dir)) !== ".staging" || !dirname(dirname(dir)).endsWith("-warehouse")) return true;
    try {
      const manifest = JSON.parse(readFileSync(member(src, name), "utf8"));
      return manifest.state !== "staged" || (manifest.owner ?? manifest.id) !== basename(dir);
    } catch {
      return true;
    }
  }).map(dirname));
  const unprotected = files.filter((name) => {
    if (/-(wal|shm|journal)$/.test(name)) return false;
    for (let parent = dirname(name); parent !== "."; parent = dirname(parent)) {
      if (protectedRoots.has(parent) || /^\.yahoo-(archive|import)-/.test(basename(parent))) return false;
    }
    return true;
  });
  const objectFile = /(^|\/)objects\/[a-f0-9]{64}\.gz(?:\.tmp-[\w-]+)?$/;
  const candidates = unprotected.filter((name) => objectFile.test(name) ||
    (name.split("/").includes(".staging") && !name.split("/").includes("objects")))
    .map((name) => ({ path: member(src, name), object: objectFile.test(name), stat: lstatSync(member(src, name)) }))
    .filter(({ stat }) => stat.mtimeMs < cutoff);
  if (!candidates.length) return [];
  const databases = databasesIn(src, unprotected);
  // A detached object directory cannot prove that any digest is unreferenced.
  if (!databases.length) return [];
  const connections: DatabaseSync[] = [];
  const referenced = new Set<string>();
  const libraries = new Map<string, string>();
  const abandoned = new Set<string>();
  const removed: string[] = [];
  try {
    for (const rel of databases) {
      const db = new DatabaseSync(member(src, rel));
      connections.push(db);
      // Serialize the last reference check and unlink against publishers.
      db.exec("BEGIN IMMEDIATE");
      const database = member(src, rel);
      if (has(db, "yahoo_library") && has(db, "yahoo_objects")) {
        const id = db.prepare("SELECT library_id FROM yahoo_library WHERE id=1").get()?.library_id;
        if (typeof id === "string" && id) libraries.set(fileIdentity(database), id);
      }
      if (has(db, "yahoo_work_claims") && db.prepare(
        "SELECT 1 FROM yahoo_work_claims WHERE released_at IS NULL AND expires_at>? LIMIT 1"
      ).get(nowMs)) return [];
      if (has(db, "yahoo_generation_jobs")) {
        // Match warehouse takeover under the writer lock. Older schemas lack lease evidence.
        const active = has(db, "yahoo_active_generation_jobs", "view")
          ? "SELECT 1 FROM yahoo_active_generation_jobs LIMIT 1"
          : "SELECT 1 FROM yahoo_generation_jobs WHERE state IN ('staging','staged','running') LIMIT 1";
        if (db.prepare(active).get()) return [];
        const failed = has(db, "yahoo_generation_leases")
          ? `SELECT coalesce(l.owner,j.job_id) AS owner FROM yahoo_generation_jobs j
             LEFT JOIN yahoo_generation_leases l USING(job_id) WHERE j.state='failed'`
          : "SELECT job_id AS owner FROM yahoo_generation_jobs WHERE state='failed'";
        for (const { owner } of db.prepare(failed).iterate()) {
          if (typeof owner === "string" && validJobId(owner)) {
            abandoned.add(join(database + "-warehouse", ".staging", owner));
          }
        }
      }
      for (const [table, column] of [
        ["yahoo_objects", "digest"], ["yahoo_capture_refs", "object_digest"],
        ["yahoo_input_objects", "digest"], ["yahoo_work_captures", "digest"],
      ]) {
        if (has(db, table)) {
          for (const row of db.prepare(`SELECT DISTINCT ${column} AS digest FROM ${table}`).iterate()) referenced.add(String(row.digest));
        }
      }
    }
    for (const { path, stat, object } of candidates) {
      if (referenced.has(basename(path).slice(0, 64)) || databases.includes(relative(src, path).split(sep).join("/"))) continue;
      if (object) {
        try {
          const owner = objectOwner(dirname(path));
          if (!owner || libraries.get(owner.database) !== owner.libraryId) continue;
        } catch {
          // Missing, damaged or moved ownership evidence cannot authorize GC.
          continue;
        }
      } else if (![...abandoned].some(dir => inside(dir, path))) continue;
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (!current?.isFile() || current.ino !== stat.ino || current.dev !== stat.dev ||
          current.mtimeMs >= cutoff || current.ctimeMs !== stat.ctimeMs || realpathSync(path) !== path) continue;
      rmSync(path);
      removed.push(path);
    }
    return removed.sort();
  } finally {
    for (const db of connections) db.close();
  }
}
