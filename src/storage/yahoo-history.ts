import { scanHistory } from "./yahoo-full.js";
import type { DatabaseSync } from "node:sqlite";
import { sqliteDatabase } from "./sqlite.js";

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

export function scanLeaves(query: LeafQuery, bytes: number, deadlineMs: number): Promise<LeafPage>;
export function scanLeaves(db: DatabaseSync, query: LeafQuery, bytes: number, deadlineMs: number): Promise<LeafPage>;
export async function scanLeaves(
  source: DatabaseSync | LeafQuery, queryOrBytes: LeafQuery | number, bytesOrDeadline: number, deadlineMs?: number,
): Promise<LeafPage> {
  const db = "prepare" in source ? source : await sqliteDatabase();
  const query = typeof queryOrBytes === "number" ? source as LeafQuery : queryOrBytes;
  const bytes = typeof queryOrBytes === "number" ? queryOrBytes : bytesOrDeadline;
  if (!query.runId || !query.captureId) throw new Error("runId and captureId are required");
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("invalid history scan budget");
  const page = await scanHistory(db, {
    runId: query.runId, captureId: query.captureId, cursor: query.cursor,
    pathPrefix: query.pointer, limit: query.limit ?? 500, scanBytes: bytes,
  }, deadlineMs ?? bytesOrDeadline, false);
  return { ...page, rows: page.rows.map(({ pointer, type, text }) => ({ pointer, type, text })) };
}
