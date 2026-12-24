import { randomUUID } from "node:crypto";
import { withSqliteTransaction } from "./sqlite.js";
import type { Lease } from "./yahoo-work.js";

export function attemptDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function runLimit(db: any, runId: string): { maxRequests: number | null; maxBytes: number | null } {
  const run = db.prepare("SELECT max_requests, max_bytes FROM yahoo_runs WHERE id = ?").get(runId);
  return {
    maxRequests: run?.max_requests == null ? null : Number(run.max_requests),
    maxBytes: run?.max_bytes == null ? null : Number(run.max_bytes),
  };
}

export function reserve(db: any, lease: Lease, host: string, nowMs: number, initialBytes = 0, taskKey?: string): string {
  if (!Number.isSafeInteger(initialBytes) || initialBytes < 0) throw new Error("invalid budget reservation");
  const id = randomUUID();
  const now = nowMs;
  withSqliteTransaction(db, () => {
    const runId = lease.runId ?? "unknown";
    const limit = runLimit(db, runId);
    const run = db.prepare("SELECT requests_used, bytes_used FROM yahoo_runs WHERE id = ?").get(runId);
    if (run) {
      const used = Number(run.requests_used);
      if (limit.maxRequests != null && used >= limit.maxRequests) throw new Error("YAHOO_REQUEST_BUDGET_EXHAUSTED");
      const usedBytes = Number(run.bytes_used);
      if (limit.maxBytes != null && usedBytes + initialBytes > limit.maxBytes) throw new Error("YAHOO_BYTE_BUDGET_EXHAUSTED");
    }
    db.prepare(
      `INSERT INTO yahoo_budget_attempts
       (attempt_id,work_key,generation,run_id,host,attempt_day,requests,bytes,stored_bytes,received_bytes,created_at,updated_at)
       VALUES (?,?,?,?,?,?,1,?,?,0,?,?)`
    ).run(id, lease.key, lease.generation, runId, host, attemptDay(now), initialBytes, initialBytes, new Date(now).toISOString(), new Date(now).toISOString());
    if (run) {
      db.prepare("UPDATE yahoo_runs SET requests_used = requests_used + 1, updated_at = ? WHERE id = ?")
        .run(new Date(now).toISOString(), runId);
      if (taskKey) {
        db.prepare("UPDATE yahoo_tasks SET attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP WHERE run_id = ? AND task_key = ?")
          .run(runId, taskKey);
      }
    }
  });
  return id;
}

export function extend(db: any, attemptId: string, bytes: number): boolean {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("invalid budget extension");
  return withSqliteTransaction(db, () => {
    const attempt = db.prepare("SELECT * FROM yahoo_budget_attempts WHERE attempt_id = ?").get(attemptId);
    if (!attempt) throw new Error(`yahoo budget attempt not found: ${attemptId}`);
    const day = String(attempt.attempt_day);
    const total = db.prepare(
      "SELECT COALESCE(SUM(stored_bytes),0) total FROM yahoo_budget_attempts WHERE attempt_day = ?"
    ).get(day);
    const run = db.prepare("SELECT max_bytes, bytes_used FROM yahoo_runs WHERE id = ?").get(attempt.run_id);
    const runTotal = db.prepare(
      "SELECT COALESCE(SUM(stored_bytes),0) total FROM yahoo_budget_attempts WHERE run_id = ?"
    ).get(attempt.run_id);
    if (run?.max_bytes != null) {
      const limit = Number(run.max_bytes);
      if (Number(total.total) + bytes > limit) return false;
      if (Number(runTotal.total) + bytes > limit) return false;
    }
    db.prepare(
      `UPDATE yahoo_budget_attempts
       SET stored_bytes = stored_bytes + ?, bytes = bytes + ?, updated_at = ?
       WHERE attempt_id = ?`
    ).run(bytes, bytes, new Date().toISOString(), attemptId);
    return true;
  });
}

export function settleAttempt(db: any, attemptId: string, stored: number, received: number): void {
  if (!Number.isSafeInteger(stored) || stored < 0) throw new Error("invalid stored byte count");
  if (!Number.isSafeInteger(received) || received < 0) throw new Error("invalid received byte count");
  withSqliteTransaction(db, () => {
    const attempt = db.prepare("SELECT run_id, stored_bytes FROM yahoo_budget_attempts WHERE attempt_id = ?").get(attemptId);
    if (!attempt) throw new Error(`yahoo budget attempt not found: ${attemptId}`);
    const prior = Number(attempt.stored_bytes ?? 0);
    const delta = stored - prior;
    db.prepare(
      `UPDATE yahoo_budget_attempts
       SET stored_bytes = ?, received_bytes = ?, updated_at = ?
       WHERE attempt_id = ?`
    ).run(stored, received, new Date().toISOString(), attemptId);
    if (delta !== 0) {
      db.prepare(
        "UPDATE yahoo_runs SET bytes_used = MAX(0, bytes_used + ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      ).run(delta, attempt.run_id);
    }
  });
}
