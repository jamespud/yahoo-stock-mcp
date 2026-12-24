import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { openDatabase } from "./database.js";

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
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

function isSqlite(path: string): boolean {
  try {
    const header = readFileSync(path).subarray(0, 16);
    return header.toString("hex") === "53514c69746520666f726d6174203300";
  } catch {
    return false;
  }
}

function digestFiles(files: BackupFile[]): string {
  return createHash("sha256")
    .update([...files].sort((a, b) => a.path.localeCompare(b.path)).map((file) => `${file.path}:${file.bytes}:${file.digest}`).join("\n"))
    .digest("hex");
}

function listFiles(root: string, skip: Set<string> = new Set()): string[] {
  const result: string[] = [];
  for (const item of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue;
    const path = join(item.parentPath, item.name);
    const rel = relative(root, path).split(sep).join("/");
    if (rel === "manifest.json" || skip.has(rel)) continue;
    result.push(rel);
  }
  return result.sort();
}

function pinLatestGeneration(dbPath: string): { readerId: string; generationId: string } | null {
  if (!isSqlite(dbPath)) return null;
  const conn = openDatabase(dbPath);
  try {
    const hasTable = conn.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='yahoo_generation_readers'").get();
    const latest = conn.db.prepare("SELECT id FROM yahoo_generations ORDER BY created_at DESC, id DESC LIMIT 1").get() as any;
    if (!hasTable || !latest?.id) return null;
    const readerId = randomUUID();
    conn.db.prepare(
      "INSERT INTO yahoo_generation_readers(reader_id,generation_id,created_at) VALUES (?,?,?)"
    ).run(readerId, String(latest.id), new Date().toISOString());
    return { readerId, generationId: String(latest.id) };
  } finally {
    conn.close();
  }
}

function releaseReader(dbPath: string, readerId: string): void {
  if (!isSqlite(dbPath)) return;
  const conn = openDatabase(dbPath);
  try {
    const hasTable = conn.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='yahoo_generation_readers'").get();
    if (hasTable) {
      conn.db.prepare("UPDATE yahoo_generation_readers SET released_at = ? WHERE reader_id = ?")
        .run(new Date().toISOString(), readerId);
    }
  } finally {
    conn.close();
  }
}

export async function backup(root: string, target: string): Promise<string> {
  const sourceRoot = resolve(root);
  const dest = resolve(target);
  if (!existsSync(sourceRoot) || !statSync(sourceRoot).isDirectory()) throw new Error(`backup source is not a directory: ${sourceRoot}`);
  if (inside(sourceRoot, dest) || dest === sourceRoot) throw new Error("backup target must be outside the source root");
  if (existsSync(dest) && readdirSync(dest).length) throw new Error(`backup target is not empty: ${dest}`);
  mkdirSync(dest, { recursive: true });

  const dbFiles = listFiles(sourceRoot).filter((rel) => rel.endsWith(".db") && isSqlite(join(sourceRoot, rel)));
  const pins: Array<{ source: string; dest: string; readerId: string }> = [];
  const files: BackupFile[] = [];
  try {
    for (const rel of dbFiles) {
      const sourceDb = join(sourceRoot, rel);
      const targetDb = join(dest, rel);
      mkdirSync(dirname(targetDb), { recursive: true });
      const pin = pinLatestGeneration(sourceDb);
      if (pin) pins.push({ source: sourceDb, dest: targetDb, readerId: pin.readerId });
      const conn = openDatabase(sourceDb);
      try {
        const escaped = targetDb.replaceAll("'", "''");
        conn.db.exec(`VACUUM INTO '${escaped}'`);
      } finally {
        conn.close();
      }
    }
    const skip = new Set<string>([
      ...dbFiles,
      ...dbFiles.flatMap((rel) => [rel + "-wal", rel + "-shm"]),
    ]);
    for (const rel of listFiles(sourceRoot, skip)) {
      const sourcePath = join(sourceRoot, rel);
      const targetPath = join(dest, rel);
      mkdirSync(dirname(targetPath), { recursive: true });
      copyFileSync(sourcePath, targetPath);
    }
    for (const pin of pins) {
      releaseReader(pin.dest, pin.readerId);
      rmSync(pin.dest + "-wal", { force: true });
      rmSync(pin.dest + "-shm", { force: true });
    }
    for (const rel of listFiles(dest)) {
      const path = join(dest, rel);
      const data = readFileSync(path);
      files.push({ path: rel, bytes: data.byteLength, digest: createHash("sha256").update(data).digest("hex") });
    }
    const manifest: BackupManifest = { version: 1, digest: digestFiles(files), files };
    writeFileSync(join(dest, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    return manifest.digest;
  } catch (error) {
    rmSync(dest, { recursive: true, force: true });
    throw error;
  } finally {
    for (const pin of pins) {
      try { releaseReader(pin.source, pin.readerId); } catch { /* best effort */ }
    }
  }
}

export async function restore(backupDir: string, target: string): Promise<void> {
  const src = resolve(backupDir);
  const dst = resolve(target);
  if (!existsSync(src) || !statSync(src).isDirectory()) throw new Error(`backup directory is missing: ${src}`);
  if (existsSync(dst) && readdirSync(dst).length) throw new Error(`restore target is not empty: ${dst}`);
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(readFileSync(join(src, "manifest.json"), "utf8"));
  } catch (error) {
    throw new Error(`backup manifest is invalid: ${String(error)}`);
  }
  if (manifest?.version !== 1 || !Array.isArray(manifest.files) || digestFiles(manifest.files) !== manifest.digest) {
    throw new Error("backup manifest digest mismatch");
  }
  for (const file of manifest.files) {
    const path = join(src, file.path);
    if (!inside(src, path)) throw new Error("backup file path escapes backup directory");
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== file.bytes) throw new Error(`backup file size mismatch: ${file.path}`);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (digest !== file.digest) throw new Error(`backup file digest mismatch: ${file.path}`);
  }
  const parent = dirname(dst);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".yahoo-restore-"));
  try {
    for (const file of manifest.files) {
      const targetPath = join(staging, file.path);
      mkdirSync(dirname(targetPath), { recursive: true });
      copyFileSync(join(src, file.path), targetPath);
    }
    if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
    renameSync(staging, dst);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function referencedDigests(dbPath: string): Set<string> {
  if (!isSqlite(dbPath)) return new Set();
  const conn = openDatabase(dbPath);
  try {
    const refs = conn.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='yahoo_capture_refs'").get();
    if (refs) {
      return new Set(conn.db.prepare("SELECT DISTINCT object_digest digest FROM yahoo_capture_refs").all().map((row: any) => String(row.digest)));
    }
    const objects = conn.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='yahoo_objects'").get();
    if (!objects) return new Set();
    return new Set(conn.db.prepare("SELECT digest FROM yahoo_objects").all().map((row: any) => String(row.digest)));
  } finally {
    conn.close();
  }
}

export async function sweep(root: string, nowMs: number): Promise<string[]> {
  const rootPath = resolve(root);
  if (!existsSync(rootPath) || !statSync(rootPath).isDirectory()) return [];
  const removed: string[] = [];
  const graceMs = 24 * 60 * 60 * 1000;
  const referenced = new Set<string>();
  for (const rel of listFiles(rootPath)) {
    if (rel.endsWith(".db") && isSqlite(join(rootPath, rel))) {
      for (const digest of referencedDigests(join(rootPath, rel))) referenced.add(digest);
    }
  }
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".staging") {
          for (const child of readdirSync(path)) {
            const childPath = join(path, child);
            if (statSync(childPath).mtimeMs < nowMs - graceMs) {
              rmSync(childPath, { recursive: true, force: true });
              removed.push(childPath);
            }
          }
          if (readdirSync(path).length === 0) rmSync(path, { recursive: true, force: true });
          continue;
        }
        walk(path);
        continue;
      }
      const temporary = entry.name.endsWith(".tmp") || entry.name.includes(".tmp-");
      if (temporary) {
        rmSync(path, { force: true });
        removed.push(path);
        continue;
      }
      if (entry.name.endsWith(".gz") && dirname(path).endsWith(`${sep}objects`)) {
        const digest = basename(path, ".gz");
        if (!referenced.has(digest) && statSync(path).mtimeMs < nowMs - graceMs) {
          rmSync(path, { force: true });
          removed.push(path);
        }
      }
    }
  };
  walk(rootPath);
  return removed.sort();
}
