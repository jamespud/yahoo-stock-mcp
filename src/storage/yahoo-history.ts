import { readBody } from "./yahoo-objects.js";
import { sqliteDatabase } from "./sqlite.js";
import { flattenResponseText } from "../providers/yahoo-transport.js";

export interface LeafQuery {
  runId: string;
  captureId: string;
  pointer?: string;
  limit?: number;
  cursor?: string;
}

export interface LeafRow {
  pointer: string;
  type: string;
  text: string | null;
}

export interface LeafPage {
  rows: LeafRow[];
  nextCursor: string | null;
  scannedBytes: number;
}

interface LeafCursor {
  v: 1;
  libraryId: string;
  runId: string;
  captureId: string;
  pointer: string;
  offset: number;
}

function encodeCursor(cursor: LeafCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function libraryId(db: any): string {
  try {
    const row = db.prepare("SELECT library_id FROM yahoo_library WHERE id = 1").get();
    return row?.library_id == null ? "" : String(row.library_id);
  } catch {
    return "";
  }
}

function decodeCursor(raw: string, query: LeafQuery, currentLibrary: string): LeafCursor {
  let value: any;
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new Error("invalid yahoo history cursor");
  }
  if (value?.v !== 1 || typeof value.pointer !== "string" || !Number.isInteger(value.offset) || value.offset < 0) {
    throw new Error("invalid yahoo history cursor");
  }
  if (value.libraryId !== currentLibrary) {
    throw new Error("yahoo history cursor belongs to another library");
  }
  if (value.runId !== query.runId || value.captureId !== query.captureId) {
    throw new Error("yahoo history cursor belongs to another capture");
  }
  return value as LeafCursor;
}

export async function scanLeaves(dbOrQuery: any, queryOrBytes: any, bytesOrDeadline?: number, maybeDeadline?: number): Promise<LeafPage> {
  let db: any;
  let query: LeafQuery;
  let deadlineMs: number;
  if (dbOrQuery && typeof dbOrQuery.prepare === "function") {
    db = dbOrQuery;
    query = queryOrBytes;
    deadlineMs = Number(maybeDeadline ?? Date.now() + 1000);
  } else {
    db = await sqliteDatabase();
    query = dbOrQuery;
    deadlineMs = Number(bytesOrDeadline ?? Date.now() + 1000);
  }
  if (!query?.runId || !query?.captureId) throw new Error("runId and captureId are required");
  const currentLibrary = libraryId(db);
  const cursor = query.cursor ? decodeCursor(query.cursor, query, currentLibrary) : null;
  if (Date.now() > deadlineMs) return { rows: [], nextCursor: cursor ? encodeCursor(cursor) : null, scannedBytes: 0 };
  const body = await readBody(db, query.runId, query.captureId);
  if (!body.byteLength) return { rows: [], nextCursor: null, scannedBytes: 0 };
  const flattened = flattenResponseText(body.toString("utf8"), "application/json");
  const leaves = flattened.leaves
    .filter((leaf) => !query.pointer || leaf.pointer.startsWith(query.pointer))
    .sort((a, b) => Buffer.compare(Buffer.from(a.pointer), Buffer.from(b.pointer)));
  const start = cursor
    ? (cursor.pointer ? leaves.findIndex((leaf) => Buffer.compare(Buffer.from(leaf.pointer), Buffer.from(cursor.pointer)) > 0) : cursor.offset)
    : 0;
  const normalizedStart = start < 0 ? leaves.length : start;
  const limit = Math.max(1, Math.min(500, query.limit ?? 500));
  const next = leaves.slice(normalizedStart, normalizedStart + limit);
  const nextCursor = normalizedStart + next.length < leaves.length
    ? encodeCursor({
        v: 1,
        libraryId: currentLibrary,
        runId: query.runId,
        captureId: query.captureId,
        pointer: next.at(-1)?.pointer ?? "",
        offset: normalizedStart + next.length,
      })
    : null;
  return {
    rows: next.map((leaf) => ({ pointer: leaf.pointer, type: leaf.type, text: leaf.text })),
    nextCursor,
    scannedBytes: body.byteLength,
  };
}
