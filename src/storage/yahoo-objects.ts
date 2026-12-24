import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { withSqliteTransaction } from "./sqlite.js";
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

export function objectKind(capture: Capture): ObjectRef["kind"] {
  if (capture.dataset === "discovery-page" || capture.dataset === "discovery-asset") return "evidence";
  const storedBytes = Buffer.byteLength(capture.bodyText, "utf8");
  if (capture.status === 200 && storedBytes === 0) return "empty";
  if (capture.status === 200) return "body";
  return "evidence";
}

export async function stageObject(root: string, capture: Capture): Promise<ObjectRef> {
  const digest = createHash("sha256").update(capture.bodyText, "utf8").digest("hex");
  const bytes = Buffer.byteLength(capture.bodyText, "utf8");
  const kind = objectKind(capture);
  const dir = resolve(root, "objects");
  mkdirSync(dir, { recursive: true });
  const finalPath = join(dir, `${digest}.gz`);
  if (!existsSync(finalPath)) {
    const tempPath = join(dir, `${digest}.gz.tmp-${randomUUID()}`);
    writeFileSync(tempPath, gzipSync(capture.bodyText, { level: 9 }));
    renameSync(tempPath, finalPath);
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

function objectPath(rootPath: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/i.test(digest)) throw new Error(`DIGEST invalid object digest: ${digest}`);
  const base = resolve(rootPath, "objects");
  const path = resolve(base, `${digest}.gz`);
  if (!path.startsWith(base + sep)) throw new Error("DIGEST object path escapes root");
  return path;
}

export async function readObjectByDigest(db: any, digest: string): Promise<Buffer> {
  const row = db.prepare("SELECT root_path FROM yahoo_objects WHERE digest = ?").get(digest);
  if (!row) throw new Error(`DIGEST object not found: ${digest}`);
  const path = objectPath(String(row.root_path), digest);
  let text: string;
  try {
    text = gunzipSync(readFileSync(path)).toString("utf8");
  } catch {
    throw new Error(`CORRUPT gzip object: ${digest}`);
  }
  const actual = createHash("sha256").update(text, "utf8").digest("hex");
  if (actual !== digest) throw new Error(`DIGEST mismatch: ${digest}`);
  return Buffer.from(text, "utf8");
}

export async function readBody(db: any, runId: string, captureId: string): Promise<Buffer> {
  const row = db.prepare(
    `SELECT o.digest, o.root_path FROM yahoo_capture_refs r
     JOIN yahoo_objects o ON o.digest = r.object_digest
     WHERE r.run_id = ? AND r.capture_id = ?`
  ).get(runId, captureId);
  if (!row) throw new Error(`DIGEST missing object ref for ${runId}/${captureId}`);
  const path = objectPath(String(row.root_path), String(row.digest));
  let text: string;
  try {
    text = gunzipSync(readFileSync(path)).toString("utf8");
  } catch {
    throw new Error(`CORRUPT gzip object for ${runId}/${captureId}`);
  }
  const digest = createHash("sha256").update(text, "utf8").digest("hex");
  if (digest !== String(row.digest)) throw new Error(`DIGEST mismatch for ${runId}/${captureId}`);
  return Buffer.from(text, "utf8");
}
