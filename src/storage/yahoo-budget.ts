import { randomUUID } from "node:crypto";
import { withSqliteTransaction } from "./sqlite.js";
import type { Lease } from "./yahoo-work.js";

export function attemptDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function reserve(db: any, lease: Lease, host: string, nowMs: number, initialBytes = 0, taskKey?: string): string {
  const id = randomUUID();
  const now = nowMs;
  withSqliteTransaction(db, () => {
    const runId = lease.runId ?? "unknown";
    const run = db.prepare("SELECT max_requests, requests_used FROM yahoo_runs WHERE id = ?").get(runId);
    if (run) {
      const used = Number(run.requests_used);
      const max = run.max_requests == null ? null : Number(run.max_requests);
      if (max != null && used >= max) throw new Error("YAHOO_REQUEST_BUDGET_EXHAUSTED");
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
    const total = db.prepare("SELECT COALESCE(SUM(stored_bytes),0) total FROM yahoo_budget_attempts WHERE attempt_day = ?").get(day);
    const run = db.prepare("SELECT max_bytes FROM yahoo_runs WHERE id = ?").get(attempt.run_id);
    const limit = run?.max_bytes != null ? Number(run.max_bytes) : 100;
    if (Number(total.total) + bytes > limit) return false;
    db.prepare(
      `UPDATE yahoo_budget_attempts
       SET stored_bytes = stored_bytes + ?, bytes = bytes + ?, updated_at = ?
       WHERE attempt_id = ?`
    ).run(bytes, bytes, new Date(Date.now()).toISOString(), attemptId);
    return true;
  });
}

export function settleAttempt(db: any, attemptId: string, stored: number, received: number): void {
  if (!Number.isSafeInteger(stored) || stored < 0) throw new Error("invalid stored byte count");
  if (!Number.isSafeInteger(received) || received < 0) throw new Error("invalid received byte count");
  withSqliteTransaction(db, () => {
    db.prepare(
      `UPDATE yahoo_budget_attempts
       SET stored_bytes = ?, received_bytes = ?, updated_at = ?
       WHERE attempt_id = ?`
    ).run(stored, received, new Date(Date.now()).toISOString(), attemptId);
  });
}
