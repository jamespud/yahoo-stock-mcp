import { createHash, randomUUID } from "node:crypto";
import { createGunzip, gunzipSync, gzipSync } from "node:zlib";
import {
  closeSync, constants, existsSync, linkSync, openSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync,
  renameSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Capture } from "../providers/yahoo-contracts.js";

export function defaultObjectRoot(): string {
  if (process.env.YAHOO_STOCK_MCP_OBJECT_ROOT) return resolve(process.env.YAHOO_STOCK_MCP_OBJECT_ROOT);
  if (process.env.YAHOO_STOCK_MCP_SQLITE_PATH) {
    const dbPath = resolve(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
    return join(dirname(dbPath), basename(dbPath) + "-objects");
  }
  return resolve("yahoo-objects");
}

export interface ObjectRef {
  digest: string;
  bytes: number;
  kind: "body" | "empty" | "evidence" | "error";
}

type ObjectCapture = Pick<Capture, "dataset" | "bodyText" | "status">;

export function isDiscovery(dataset: string): boolean {
  return dataset === "discovery-page" || dataset === "discovery-asset";
}

export function objectKind(capture: ObjectCapture): ObjectRef["kind"] {
  if (isDiscovery(capture.dataset)) return "evidence";
  const storedBytes = Buffer.byteLength(capture.bodyText, "utf8");
  if (capture.status === 200 && storedBytes === 0) return "empty";
  if (capture.status === 200) return "body";
  return "evidence";
}

export async function stageObject(root: string, capture: ObjectCapture): Promise<ObjectRef> {
  return publishObject(root, capture);
}

export const OBJECT_OWNER = ".yahoo-owner.json";

interface ObjectOwner {
  database: string;
  directory: string;
  libraryId: string;
}

// Bind physical files across the atomic staging rename. A pathname alone can
// be reused by a different library, and restores retain the source library ID.
export function fileIdentity(path: string): string {
  const stat = statSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

// Only initialize private directories. Existing unmarked trees may contain
// another database's objects and must never acquire an owner retroactively.
export function writeObjectOwner(staging: string, databasePath: string, db: DatabaseSync): void {
  const libraryId = db.prepare("SELECT library_id FROM yahoo_library WHERE id=1").get()?.library_id;
  if (typeof libraryId !== "string" || !libraryId) throw new Error("missing object library ID");
  const owner: ObjectOwner = { database: fileIdentity(databasePath), directory: fileIdentity(staging), libraryId };
  writeFileSync(join(staging, OBJECT_OWNER), JSON.stringify(owner), { flag: "wx", flush: true });
}

function readOwnerMarker(directory: string): ObjectOwner | undefined {
  const path = join(directory, OBJECT_OWNER);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 32768) throw new Error("invalid object owner file");
  const owner = JSON.parse(readFileSync(path, "utf8"));
  if (typeof owner?.database !== "string" || typeof owner.libraryId !== "string" ||
      !owner.libraryId || typeof owner.directory !== "string") throw new Error("invalid object owner");
  return owner;
}

export function objectOwner(directory: string): ObjectOwner | undefined {
  const owner = readOwnerMarker(directory);
  if (owner && owner.directory !== fileIdentity(directory)) throw new Error("invalid object owner");
  return owner;
}

// The configured parent may have a local alias. Never follow links at the
// library root, its private objects directory or the object itself.
function checkDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error("unsafe Yahoo object directory symlink: " + path);
}

// The database in a backup staging directory is a VACUUM copy. Compare
// the live owner with the source file, using the frozen library identity.
export function assertObjectOwner(db: DatabaseSync, root: string, source?: string): void {
  checkDirectory(root);
  const dir = join(root, "objects");
  checkDirectory(dir);
  const owner = readOwnerMarker(dir);
  if (!owner) return; // Legacy unmarked roots remain readable and ineligible for GC.
  const database = source ?? db.prepare("PRAGMA database_list").get()?.file;
  if (!database || typeof database !== "string" ||
      owner.libraryId !== db.prepare("SELECT library_id FROM yahoo_library WHERE id=1").get()?.library_id) {
    throw new Error("object directory belongs to another library");
  }
  // A verifier snapshot copies both files and rebases the root beside its
  // private database. A copied marker never grants write or sweep rights.
  const sameDb = owner.database === fileIdentity(database);
  const sameDir = owner.directory === fileIdentity(dir);
  if (sameDb !== sameDir || (!sameDb && (source || root !== database + "-objects"))) {
    throw new Error("object directory belongs to another library");
  }
}

function prepareObjectDirectory(root: string, writer?: DatabaseSync): string {
  const dir = resolve(root, "objects");
  checkDirectory(root);
  checkDirectory(dir);
  const configured = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  const managed = configured && configured !== ":memory:" && resolve(root) === defaultObjectRoot();
  if (!existsSync(dir)) {
    if (!managed) {
      mkdirSync(dir, { recursive: true });
    } else {
      if (!existsSync(root)) mkdirSync(root, { recursive: true });
      // Publish the binding with the directory, before another writer can
      // mistake a partially initialized directory for a legacy shared root.
      const staging = mkdtempSync(join(root, ".yahoo-objects-"));
      try {
        const db = new DatabaseSync(configured, { readOnly: true });
        try {
          writeObjectOwner(staging, configured, db);
        } finally {
          db.close();
        }
        try {
          renameSync(staging, dir);
        } catch (error) {
          if (!existsSync(dir)) throw error;
        }
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
  }
  checkDirectory(dir);
  const owner = objectOwner(dir);
  if (owner && (!managed || owner.database !== fileIdentity(configured) ||
      (writer && owner.libraryId !== writer.prepare("SELECT library_id FROM yahoo_library WHERE id=1").get()?.library_id))) {
    throw new Error("object directory belongs to another library");
  }
  return dir;
}

export function publishObject(root: string, capture: ObjectCapture, writer?: DatabaseSync): ObjectRef {
  if (isDiscovery(capture.dataset) && capture.bodyText) throw new Error("discovery body must be stripped");
  const digest = createHash("sha256").update(capture.bodyText, "utf8").digest("hex");
  const bytes = Buffer.byteLength(capture.bodyText, "utf8");
  const kind = objectKind(capture);
  const dir = prepareObjectDirectory(root, writer);
  const finalPath = join(dir, `${digest}.gz`);
  const existed = existsSync(finalPath);
  if (!existed) {
    const tempPath = join(dir, `${digest}.gz.tmp-${randomUUID()}`);
    try {
      writeFileSync(tempPath, gzipSync(capture.bodyText, { level: 9 }), { flag: "wx", flush: true });
      // Publish without replacing a concurrent writer's immutable object.
      try {
        linkSync(tempPath, finalPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } finally {
      rmSync(tempPath, { force: true });
    }
  }
  readVerifiedObject(root, digest, bytes);
  // An old orphan can be claimed again before its new SQLite reference commits.
  if (existed) {
    const now = new Date();
    utimesSync(finalPath, now, now);
  }
  return { digest, bytes, kind };
}

// A digest can first appear as restricted evidence. A subsequent successful
// response makes those same bytes eligible for frozen inputs in either order.
export function registerObject(db: DatabaseSync, ref: ObjectRef, root: string, createdAt: string): void {
  const row = db.prepare(`INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at)
    VALUES (?,?,?,?,?) ON CONFLICT(digest) DO UPDATE SET kind=CASE
      WHEN excluded.kind IN ('body','empty') THEN excluded.kind ELSE yahoo_objects.kind END
    RETURNING bytes,root_path`).get(ref.digest, ref.bytes, ref.kind, root, createdAt);
  if (row?.bytes !== ref.bytes) throw new Error(`DIGEST object length mismatch: ${ref.digest}`);
  if (row.root_path !== root) {
    assertObjectOwner(db, String(row.root_path));
    readVerifiedObject(String(row.root_path), ref.digest, ref.bytes);
  }
}

export function objectPath(rootPath: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/i.test(digest)) throw new Error(`DIGEST invalid object digest: ${digest}`);
  const base = resolve(rootPath, "objects");
  const path = resolve(base, `${digest}.gz`);
  if (!path.startsWith(base + sep)) throw new Error("DIGEST object path escapes root");
  return path;
}

function checkedFile(root: string, digest: string) {
  const path = objectPath(root, digest);
  checkDirectory(root);
  checkDirectory(dirname(path));
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`CORRUPT missing or unsafe gzip object: ${digest}`);
  return { path, identity: [path, stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":") };
}

function compressedBytes(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function verifyBody(body: Buffer, digest: string, bytes: number): Buffer {
  if (body.length !== bytes || createHash("sha256").update(body).digest("hex") !== digest) {
    throw new Error(`DIGEST or length mismatch: ${digest}`);
  }
  return body;
}

export function readVerifiedObject(root: string, digest: string, bytes: number): Buffer {
  const { path } = checkedFile(root, digest);
  let body: Buffer;
  try {
    body = gunzipSync(compressedBytes(path), { maxOutputLength: Math.max(bytes, 1) });
  } catch {
    throw new Error(`CORRUPT gzip object: ${digest}`);
  }
  return verifyBody(body, digest, bytes);
}

export async function readObjectByDigest(db: any, digest: string): Promise<Buffer> {
  const row = db.prepare("SELECT root_path,bytes FROM yahoo_objects WHERE digest = ?").get(digest);
  if (!row) throw new Error(`DIGEST object not found: ${digest}`);
  assertObjectOwner(db, String(row.root_path));
  return readVerifiedObject(String(row.root_path), digest, Number(row.bytes));
}

const emptyDigest = createHash("sha256").digest("hex");

function captureReference(db: DatabaseSync, runId: string, captureId: string) {
  const row = db.prepare(`SELECT c.dataset,c.http_status,c.error,c.byte_length,c.digest AS capture_digest,
      o.digest,o.root_path,o.bytes,o.kind,r.leaf_count,t.dataset AS task_dataset
    FROM yahoo_captures c JOIN yahoo_capture_refs r ON r.run_id=c.run_id AND r.capture_id=c.id
    JOIN yahoo_objects o ON o.digest=r.object_digest
    LEFT JOIN yahoo_tasks t ON t.run_id=c.run_id AND t.task_key=c.task_key
    WHERE c.run_id=? AND c.id=?`).get(runId, captureId);
  if (!row) throw new Error(`DIGEST missing Yahoo capture reference for ${runId}/${captureId}`);
  // Stripped discovery and failed sends retain source evidence in the
  // capture. Only the empty object may stand in for their absent payload.
  const stripped = isDiscovery(String(row.dataset)) || isDiscovery(String(row.task_dataset));
  const failedSend = row.http_status === 0 && row.byte_length === 0 && row.error != null;
  // A legacy evidence object can also have successful consumers. Only
  // body and empty make an assertion about the stored byte length.
  if ((row.kind === "empty" && row.bytes !== 0) || (row.kind === "body" && row.bytes === 0)) {
    throw new Error(`DIGEST object kind mismatch for Yahoo capture ${runId}/${captureId}`);
  }
  const matches = stripped || failedSend
    ? row.digest === emptyDigest && row.bytes === 0 && row.leaf_count === 0
    : row.digest === row.capture_digest && row.bytes === row.byte_length;
  if (!matches) throw new Error(`DIGEST or length mismatch for Yahoo capture ${runId}/${captureId}`);
  return row;
}

export function assertCaptureReference(db: DatabaseSync, runId: string, captureId: string): void {
  captureReference(db, runId, captureId);
}

export async function readBody(db: DatabaseSync, runId: string, captureId: string): Promise<Buffer> {
  const row = captureReference(db, runId, captureId);
  assertObjectOwner(db, String(row.root_path));
  return readVerifiedObject(String(row.root_path), String(row.digest), Number(row.bytes));
}

export const readCaptureBody = readBody;

// Keep at most one paused inflater. A cursor only needs the uncompressed
// offset: after eviction or restart we can replay the prefix from the gzip.
// No file descriptor remains open between calls.
function startScan(path: string, identity: string) {
  const compressed = compressedBytes(path);
  const stream = createGunzip();
  const iterator = stream[Symbol.asyncIterator]();
  stream.end(compressed);
  return { identity, stream, iterator, chunks: [] as Buffer[], length: 0, offset: 0 };
}
let partial: ReturnType<typeof startScan> | undefined;

export async function scanBody(
  db: DatabaseSync, runId: string, captureId: string, offset: number, budget: number, deadline: number,
  allowSmallObject: boolean,
): Promise<{ body: Buffer | null; scannedBytes: number }> {
  const ref = captureReference(db, runId, captureId);
  const root = String(ref.root_path), digest = String(ref.digest), bytes = Number(ref.bytes);
  assertObjectOwner(db, root);
  if (offset > bytes) throw new Error("invalid history cursor offset");
  // Public scans have a soft byte limit. Preserve whole-object progress for
  // small responses, but split large objects before parsing or releasing rows.
  if (!offset && (bytes <= budget || (allowSmallObject && bytes <= 4096))) {
    return { body: readVerifiedObject(root, digest, bytes), scannedBytes: bytes };
  }
  const { path, identity } = checkedFile(root, digest);
  const scan = partial?.identity === identity && partial.offset === offset
    ? partial : startScan(path, identity);
  if (scan === partial) partial = undefined;
  const end = Math.min(bytes, offset + budget);
  try {
    while (scan.length < end || end === bytes) {
      const chunk = await scan.iterator.next();
      if (chunk.done) {
        const body = verifyBody(Buffer.concat(scan.chunks), digest, bytes);
        return { body, scannedBytes: bytes - offset };
      }
      scan.length += chunk.value.length;
      if (scan.length > bytes) throw new Error("unexpected gzip length");
      scan.chunks.push(chunk.value);
      if (scan.length > offset && scan.length < bytes && Date.now() >= deadline) break;
    }
    scan.offset = Math.min(end, scan.length);
    partial?.stream.destroy();
    // Cap retained decoded data when a client abandons its cursor.
    if (scan.length <= 8 * 1024 * 1024) partial = scan;
    else {
      scan.stream.destroy();
      partial = undefined;
    }
    return { body: null, scannedBytes: scan.offset - offset };
  } catch {
    scan.stream.destroy();
    throw new Error(`CORRUPT gzip object: ${digest}`);
  }
}
