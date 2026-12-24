import { randomUUID } from "node:crypto";
import { withSqliteTransaction } from "./sqlite.js";
import type {
  Capture,
  YahooTask,
} from "../providers/yahoo-contracts.js";
import { stableRequestKey } from "../providers/yahoo-contracts.js";

export interface Lease {
  key: string;
  runId?: string;
  owner: string;
  generation: number;
  expiresAt: number;
}

function workKey(task: YahooTask): string {
  // The canonical request is the shared-fetch identity. Scope and variant stay
  // with each consumer so two runs can reuse one response without confusing
  // their completion state.
  return stableRequestKey(task.request);
}

function canonicalQueryFor(task: YahooTask): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(task.request.query ?? {})) {
    if (value === undefined) continue;
    out[key] = String(value);
  }
  return out;
}

export function claim(db: any, runId: string, task: YahooTask, nowMs: number): Lease | null {
  const key = workKey(task);
  const requestKey = key;
  const now = nowMs;
  return withSqliteTransaction(db, () => {
    const existing = db.prepare("SELECT work_key FROM yahoo_works WHERE work_key = ?").get(key);
    if (!existing) {
      db.prepare(
        `INSERT INTO yahoo_works
         (work_key,request_key,task_key,dataset,scope_key,variant,host,path,query_json,body_text,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        key,
        requestKey,
        task.taskKey,
        task.dataset,
        task.scopeKey,
        task.variant,
        task.request.host,
        task.request.path,
        JSON.stringify(canonicalQueryFor(task)),
        task.request.body ? JSON.stringify(task.request.body) : null,
        now,
        now
      );
    }
    const previous = db.prepare(
      `SELECT generation, expires_at, released_at FROM yahoo_work_claims
       WHERE work_key = ? ORDER BY generation DESC LIMIT 1`
    ).get(key);
    if (previous && previous.released_at == null && Number(previous.expires_at) > now) return null;
    const generation = previous ? Number(previous.generation) + 1 : 1;
    const owner = randomUUID();
    const expiresAt = now + 60_000;
    db.prepare(
      `INSERT INTO yahoo_work_claims
       (work_key,generation,owner,run_id,expires_at,claimed_at)
       VALUES (?,?,?,?,?,?)`
    ).run(key, generation, owner, runId, expiresAt, now);
    return { key, runId, owner, generation, expiresAt };
  });
}

export function release(db: any, lease: Lease, nowMs: number): void {
  db.prepare(
    "UPDATE yahoo_work_claims SET released_at = ? WHERE work_key = ? AND generation = ? AND owner = ? AND released_at IS NULL"
  ).run(nowMs, lease.key, lease.generation, lease.owner);
}

export function publish(
  db: any,
  lease: Lease,
  capture: Capture,
  children: YahooTask[],
  nowMs: number
): void {
  const now = nowMs;
  withSqliteTransaction(db, () => {
    const claimRow = db.prepare(
      `SELECT 1 FROM yahoo_work_claims
       WHERE work_key = ? AND generation = ? AND owner = ? AND expires_at > ?`
    ).get(lease.key, lease.generation, lease.owner, now);
    if (!claimRow) throw new Error(`STALE_LEASE: ${lease.key}/${lease.generation}`);
    db.prepare(
      `INSERT OR REPLACE INTO yahoo_work_captures
       (work_key,generation,capture_id,digest,byte_length,body_text,fetched_at,published,active_consumers,created_at)
       VALUES (?,?,?,?,?,?,?,1,1,?)`
    ).run(
      lease.key,
      lease.generation,
      capture.id,
      capture.digest,
      capture.byteLength,
      null,
      capture.fetchedAt,
      new Date(now).toISOString()
    );
    db.prepare(
      `INSERT OR REPLACE INTO yahoo_work_consumers (work_key,run_id,task_key,generation,published_at)
       VALUES (?,?,?,?,?)`
    ).run(lease.key, lease.runId ?? "unknown", capture.taskKey, lease.generation, now);
    db.prepare(
      "UPDATE yahoo_work_claims SET released_at = ? WHERE work_key = ? AND generation = ?"
    ).run(now, lease.key, lease.generation);
  });
}
