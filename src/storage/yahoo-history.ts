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

export async function scanLeaves(dbOrQuery: any, queryOrBytes: any, bytesOrDeadline?: number, maybeDeadline?: number): Promise<LeafPage> {
  let db: any;
  let query: LeafQuery;
  let bytes: number;
  let deadlineMs: number;
  if (dbOrQuery && typeof dbOrQuery.prepare === "function") {
    db = dbOrQuery;
    query = queryOrBytes;
    bytes = Number(bytesOrDeadline ?? 4096);
    deadlineMs = Number(maybeDeadline ?? Date.now() + 1000);
  } else {
    db = await sqliteDatabase();
    query = dbOrQuery;
    bytes = Number(queryOrBytes ?? 4096);
    deadlineMs = Number(bytesOrDeadline ?? Date.now() + 1000);
  }
  if (Date.now() > deadlineMs) return { rows: [], nextCursor: query.cursor ?? "0", scannedBytes: 0 };
  const body = await readBody(db, query.runId, query.captureId);
  if (!body.byteLength) return { rows: [], nextCursor: "0", scannedBytes: 0 };
  const contentType = "application/json";
  const flattened = flattenResponseText(body.toString("utf8"), contentType);
  const rows = flattened.leaves.map((leaf) => ({ pointer: leaf.pointer, type: leaf.type, text: leaf.text }));
  const limit = Math.max(1, Math.min(500, query.limit ?? 500));
  const cursor = query.cursor ? Number(query.cursor) : 0;
  const nextRows = rows.slice(cursor, cursor + limit);
  const nextCursor = cursor + nextRows.length < rows.length ? String(cursor + nextRows.length) : null;
  return { rows: nextRows, nextCursor: nextCursor ?? "0", scannedBytes: body.byteLength };
}
