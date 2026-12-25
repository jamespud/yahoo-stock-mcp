import { randomUUID } from "node:crypto";
import { withSqliteTransaction } from "./sqlite.js";
import { assertCurrentLease, type Lease } from "./yahoo-work.js";

export interface BudgetLimits {
  maxRequests?: number | null;
  maxBytes?: number | null;
}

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

export function setBudgetLimit(db: any, scope: string, limits: BudgetLimits): void {
  if (!scope.trim()) throw new Error("budget scope is required");
  const maxRequests = limits.maxRequests == null ? null : Number(limits.maxRequests);
  const maxBytes = limits.maxBytes == null ? null : Number(limits.maxBytes);
  if (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 0)) throw new Error("invalid budget request limit");
  if (maxBytes !== null && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw new Error("invalid budget byte limit");
  db.prepare(
    `INSERT INTO yahoo_budget_limits(scope,max_requests,max_bytes,updated_at) VALUES (?,?,?,?)
     ON CONFLICT(scope) DO UPDATE SET max_requests=excluded.max_requests,max_bytes=excluded.max_bytes,updated_at=excluded.updated_at`
  ).run(scope, maxRequests, maxBytes, new Date().toISOString());
}

// Recheck under the same writer lock as reserve/extend, including a
// concurrent resume by child ID. A child may never spend its siblings’ share.
export function groupRemaining(db: any, runId: string): BudgetLimits {
  const row = db.prepare(`SELECT l.max_requests, l.max_bytes,
      COALESCE(SUM(a.requests),0) used, COALESCE(SUM(a.stored_bytes),0) bytes
    FROM yahoo_scope_results target
    JOIN yahoo_budget_limits l ON l.scope='group:' || target.group_id
    JOIN yahoo_scope_results child ON child.group_id=target.group_id
    LEFT JOIN yahoo_budget_attempts a ON a.run_id=child.run_id
    WHERE target.run_id=? GROUP BY target.group_id`).get(runId);
  return {
    maxRequests: row?.max_requests == null ? null : Math.max(0, row.max_requests - row.used),
    maxBytes: row?.max_bytes == null ? null : Math.max(0, row.max_bytes - row.bytes),
  };
}

function scopeFilter(scope: string, day: string, market: string): { where: string; params: any[] } | null {
  if (scope === "global") return { where: "1=1", params: [] };
  if (scope === `global:day:${day}`) return { where: "attempt_day = ?", params: [day] };
  if (scope === `market:${market}:day:${day}`) return { where: "upper(market) = ? AND attempt_day = ?", params: [market.toUpperCase(), day] };
  if (scope.startsWith("market:")) return { where: "upper(market) = ?", params: [scope.slice("market:".length).toUpperCase()] };
  return null;
}

function assertScopeLimits(
  db: any,
  scopes: string[],
  day: string,
  market: string,
  addRequests: number,
  addBytes: number
): void {
  for (const scope of scopes) {
    const limit = db.prepare("SELECT max_requests,max_bytes FROM yahoo_budget_limits WHERE scope = ?").get(scope) as any;
    if (!limit) continue;
    const filter = scopeFilter(scope, day, market);
    if (!filter) continue;
    const usage = db.prepare(
      `SELECT COALESCE(SUM(requests),0) requests, COALESCE(SUM(stored_bytes),0) bytes
       FROM yahoo_budget_attempts WHERE ${filter.where}`
    ).get(...filter.params) as any;
    if (limit.max_requests != null && Number(usage.requests) + addRequests > Number(limit.max_requests)) {
      throw new Error("YAHOO_REQUEST_BUDGET_EXHAUSTED");
    }
    if (limit.max_bytes != null && Number(usage.bytes) + addBytes > Number(limit.max_bytes)) {
      throw new Error("YAHOO_BYTE_BUDGET_EXHAUSTED");
    }
  }
}

function budgetScopes(day: string, market: string): string[] {
  return [`global:day:${day}`, `market:${market}:day:${day}`, "global", `market:${market}`];
}

export function reserve(db: any, lease: Lease, host: string, nowMs: number | (() => number), initialBytes = 0, taskKey?: string): string {
  if (!Number.isSafeInteger(initialBytes) || initialBytes < 0) throw new Error("invalid budget reservation");
  const id = randomUUID();
  withSqliteTransaction(db, () => {
    const now = typeof nowMs === "function" ? nowMs() : nowMs;
    const runId = lease.runId ?? "unknown";
    // Probes and standalone budget reservations have no task or persisted
    // work. A real claim is fenced even when the caller omits task counters.
    if (taskKey != null || db.prepare(`SELECT 1 FROM yahoo_works WHERE work_key=?
        UNION ALL SELECT 1 FROM yahoo_tasks WHERE run_id=? LIMIT 1`).get(lease.key, runId)) {
      assertCurrentLease(db, lease, now);
    }
    const retry = db.prepare("SELECT retry_at_ms FROM yahoo_host_retry_at WHERE host=?").get(host);
    if (retry && retry.retry_at_ms > now) {
      throw Object.assign(new Error("YAHOO_HOST_COOLDOWN"), { host, retryAfterMs: retry.retry_at_ms - now });
    }
    const market = String(lease.market ?? "GLOBAL").toUpperCase();
    const day = attemptDay(now);
    const remaining = groupRemaining(db, runId);
    if (remaining.maxRequests === 0) throw new Error("YAHOO_REQUEST_BUDGET_EXHAUSTED");
    if (remaining.maxBytes != null && (remaining.maxBytes === 0 || initialBytes > remaining.maxBytes)) throw new Error("YAHOO_BYTE_BUDGET_EXHAUSTED");
    const limit = runLimit(db, runId);
    const run = db.prepare("SELECT requests_used, bytes_used FROM yahoo_runs WHERE id = ?").get(runId);
    if (run) {
      const used = Number(run.requests_used);
      if (limit.maxRequests != null && used >= limit.maxRequests) throw new Error("YAHOO_REQUEST_BUDGET_EXHAUSTED");
      const usedBytes = Number(run.bytes_used);
      if (limit.maxBytes != null && usedBytes + initialBytes > limit.maxBytes) throw new Error("YAHOO_BYTE_BUDGET_EXHAUSTED");
    }
    assertScopeLimits(db, budgetScopes(day, market), day, market, 1, initialBytes);
    db.prepare(
      `INSERT INTO yahoo_budget_attempts
       (attempt_id,work_key,generation,run_id,host,attempt_day,market,requests,bytes,stored_bytes,received_bytes,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?)`
    ).run(
      id, lease.key, lease.generation, runId, host, day, market, 1, initialBytes, initialBytes,
      new Date(now).toISOString(), new Date(now).toISOString()
    );
    if (run) {
      db.prepare("UPDATE yahoo_runs SET requests_used = requests_used + 1, bytes_used = bytes_used + ?, updated_at = ? WHERE id = ?")
        .run(initialBytes, new Date(now).toISOString(), runId);
      if (taskKey) {
        db.prepare("UPDATE yahoo_tasks SET attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP WHERE run_id = ? AND task_key = ?")
          .run(runId, taskKey);
      }
    }
  });
  return id;
}

// Only the first beforeRequest notification from a custom adapter proves
// that its capture-only fallback reservation never went on the wire.
export function cancelUnsentFallback(db: any, attemptId: string, runId: string, taskKey: string): void {
  withSqliteTransaction(db, () => {
    const removed = db.prepare(`DELETE FROM yahoo_budget_attempts
      WHERE attempt_id=? AND run_id=? AND stored_bytes=0 AND received_bytes=0`).run(attemptId, runId);
    if (!removed.changes) throw new Error("Invalid Yahoo fallback reservation");
    db.prepare("UPDATE yahoo_runs SET requests_used=requests_used-1 WHERE id=?").run(runId);
    db.prepare("UPDATE yahoo_tasks SET attempts=attempts-1 WHERE run_id=? AND task_key=?").run(runId, taskKey);
  });
}

export function extend(db: any, attemptId: string, bytes: number): boolean {
  return withSqliteTransaction(db, () => extendInTransaction(db, attemptId, bytes));
}

export function extendInTransaction(db: any, attemptId: string, bytes: number): boolean {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("invalid budget extension");
  const attempt = db.prepare("SELECT * FROM yahoo_budget_attempts WHERE attempt_id = ?").get(attemptId);
  if (!attempt) throw new Error(`yahoo budget attempt not found: ${attemptId}`);
  const remaining = groupRemaining(db, attempt.run_id);
  if (remaining.maxBytes != null && bytes > remaining.maxBytes) return false;
  const run = db.prepare("SELECT max_bytes, bytes_used FROM yahoo_runs WHERE id = ?").get(attempt.run_id);
  if (run?.max_bytes != null) {
    const runTotal = db.prepare(
      "SELECT COALESCE(SUM(stored_bytes),0) total FROM yahoo_budget_attempts WHERE run_id = ?"
    ).get(attempt.run_id);
    if (Number(runTotal.total) + bytes > Number(run.max_bytes)) return false;
  }
  const market = String(attempt.market ?? "GLOBAL").toUpperCase();
  const day = String(attempt.attempt_day);
  try {
    assertScopeLimits(db, budgetScopes(day, market), day, market, 0, bytes);
  } catch (error) {
    if (error instanceof Error && /YAHOO_(REQUEST|BYTE)_BUDGET_EXHAUSTED/.test(error.message)) return false;
    throw error;
  }
  db.prepare(
    `UPDATE yahoo_budget_attempts
     SET stored_bytes = stored_bytes + ?, bytes = bytes + ?, updated_at = ?
     WHERE attempt_id = ?`
  ).run(bytes, bytes, new Date().toISOString(), attemptId);
  db.prepare(
    "UPDATE yahoo_runs SET bytes_used = bytes_used + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
  ).run(bytes, attempt.run_id);
  return true;
}

export function recordReceivedBytes(db: any, attemptId: string, bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("invalid received byte count");
  const result = db.prepare(`UPDATE yahoo_budget_attempts SET received_bytes=received_bytes+?, updated_at=?
    WHERE attempt_id=?`).run(bytes, new Date().toISOString(), attemptId);
  if (!result.changes) throw new Error(`yahoo budget attempt not found: ${attemptId}`);
}

export function settleAttempt(db: any, attemptId: string, stored: number, received: number): void {
  return withSqliteTransaction(db, () => settleAttemptInTransaction(db, attemptId, stored, received));
}

export function settleAttemptInTransaction(db: any, attemptId: string, stored: number, received?: number): void {
  if (!Number.isSafeInteger(stored) || stored < 0) throw new Error("invalid stored byte count");
  if (received !== undefined && (!Number.isSafeInteger(received) || received < 0)) throw new Error("invalid received byte count");
  const attempt = db.prepare("SELECT run_id, stored_bytes FROM yahoo_budget_attempts WHERE attempt_id = ?").get(attemptId);
  if (!attempt) throw new Error(`yahoo budget attempt not found: ${attemptId}`);
  const prior = Number(attempt.stored_bytes ?? 0);
  const delta = stored - prior;
  db.prepare(
    `UPDATE yahoo_budget_attempts
     SET stored_bytes = ?, received_bytes = COALESCE(?, received_bytes), updated_at = ?
     WHERE attempt_id = ?`
  ).run(stored, received ?? null, new Date().toISOString(), attemptId);
  if (delta !== 0) {
    db.prepare(
      "UPDATE yahoo_runs SET bytes_used = MAX(0, bytes_used + ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?"
    ).run(delta, attempt.run_id);
  }
}
