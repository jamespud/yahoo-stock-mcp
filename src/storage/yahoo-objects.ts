import { createHash, randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync,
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

export function objectKind(capture: ObjectCapture): ObjectRef["kind"] {
  if (capture.dataset === "discovery-page" || capture.dataset === "discovery-asset") return "evidence";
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

export function objectOwner(directory: string): ObjectOwner | undefined {
  const path = join(directory, OBJECT_OWNER);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 32768) throw new Error("invalid object owner file");
  const owner = JSON.parse(readFileSync(path, "utf8"));
  if (typeof owner?.database !== "string" || typeof owner.libraryId !== "string" ||
      !owner.libraryId || owner.directory !== fileIdentity(directory)) throw new Error("invalid object owner");
  return owner;
}

function prepareObjectDirectory(root: string): string {
  const dir = resolve(root, "objects");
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
  const owner = objectOwner(dir);
  if (owner && (!managed || owner.database !== fileIdentity(configured))) {
    throw new Error("object directory belongs to another library");
  }
  return dir;
}

export function publishObject(root: string, capture: ObjectCapture): ObjectRef {
  const digest = createHash("sha256").update(capture.bodyText, "utf8").digest("hex");
  const bytes = Buffer.byteLength(capture.bodyText, "utf8");
  const kind = objectKind(capture);
  const dir = prepareObjectDirectory(root);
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

export async function readCaptureBody(db: any, runId: string, captureId: string): Promise<Buffer> {
  const ref = db.prepare("SELECT 1 FROM yahoo_capture_refs WHERE run_id = ? AND capture_id = ?").get(runId, captureId);
  if (ref) return readBody(db, runId, captureId);
  const row = db.prepare("SELECT body_text, byte_length FROM yahoo_captures WHERE run_id = ? AND id = ?").get(runId, captureId);
  if (!row) throw new Error(`capture not found: ${runId}/${captureId}`);
  if (String(row.body_text ?? "") === "" && Number(row.byte_length) > 0) {
    throw new Error(`DIGEST missing object ref for ${runId}/${captureId}`);
  }
  return Buffer.from(String(row.body_text ?? ""), "utf8");
}

export function objectPath(rootPath: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/i.test(digest)) throw new Error(`DIGEST invalid object digest: ${digest}`);
  const base = resolve(rootPath, "objects");
  const path = resolve(base, `${digest}.gz`);
  if (!path.startsWith(base + sep)) throw new Error("DIGEST object path escapes root");
  return path;
}

export function readVerifiedObject(root: string, digest: string, bytes: number): Buffer {
  const path = objectPath(root, digest);
  let body: Buffer;
  try {
    body = gunzipSync(readFileSync(path));
  } catch {
    throw new Error(`CORRUPT gzip object: ${digest}`);
  }
  if (body.length !== bytes || createHash("sha256").update(body).digest("hex") !== digest) {
    throw new Error(`DIGEST or length mismatch: ${digest}`);
  }
  return body;
}

export async function readObjectByDigest(db: any, digest: string): Promise<Buffer> {
  const row = db.prepare("SELECT root_path,bytes FROM yahoo_objects WHERE digest = ?").get(digest);
  if (!row) throw new Error(`DIGEST object not found: ${digest}`);
  return readVerifiedObject(String(row.root_path), digest, Number(row.bytes));
}

export async function readBody(db: any, runId: string, captureId: string): Promise<Buffer> {
  const row = db.prepare(
    `SELECT o.digest, o.root_path, o.bytes FROM yahoo_capture_refs r
     JOIN yahoo_objects o ON o.digest = r.object_digest
     WHERE r.run_id = ? AND r.capture_id = ?`
  ).get(runId, captureId);
  if (!row) throw new Error(`DIGEST missing object ref for ${runId}/${captureId}`);
  return readVerifiedObject(String(row.root_path), String(row.digest), Number(row.bytes));
}
