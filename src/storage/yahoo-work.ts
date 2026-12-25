import { createHash, randomUUID } from "node:crypto";
import { withSqliteTransaction } from "./sqlite.js";
import type {
  Capture,
  YahooTask,
} from "../providers/yahoo-contracts.js";
import { stableRequestKey } from "../providers/yahoo-contracts.js";

const REUSE_TTL_MS = 5 * 60_000;

export interface Lease {
  key: string;
  runId?: string;
  market?: string;
  owner: string;
  generation: number;
  expiresAt: number;
  reuse?: {
    captureId: string;
    digest: string;
    byteLength: number;
    fetchedAt: string;
    contentType: string;
    status: number;
    error: string | null;
    redactedPaths: string[];
    dynamic: boolean;
  };
}

function marketForTask(task: YahooTask, manifest: Record<string, any>): string {
  const scope = task.scopeKey;
  const scoped = /^(?:market|universe|probe):([^:]+)/.exec(scope)?.[1];
  const region = task.request.query?.region ?? task.request.query?.market;
  const explicit = manifest.universe?.[0] ?? manifest.regions?.[0];
  return String(scoped ?? manifest.universe?.[0] ?? region ?? explicit ?? "GLOBAL").trim().toUpperCase() || "GLOBAL";
}

function workKey(db: any, runId: string, task: YahooTask): { key: string; market: string } {
  const run = db.prepare(
    "SELECT id,work_snapshot,manifest_json,catalog_version FROM yahoo_runs WHERE id = ?"
  ).get(runId) as any;
  let manifest: Record<string, any> = {};
  try {
    const parsed = JSON.parse(String(run?.manifest_json ?? "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) manifest = parsed;
  } catch { /* malformed manifests are rejected by the run executor */ }
  const snapshot = String(run?.work_snapshot ?? run?.id ?? "direct");
  const query = task.request.query ?? {};
  const requestKey = stableRequestKey(task.request);
  // A regional directory has two consumers. The scope label changes the
  // downstream work, but the request, market and snapshot are identical.
  const regional = /^(?:market|universe):([^:]+)/.exec(task.scopeKey);
  const identity = {
    v: 2,
    snapshot,
    source: "yahoo",
    dataset: task.dataset,
    scopeKey: task.dataset === "search" ? "search" : regional ? "market:" + regional[1].toUpperCase() : task.scopeKey,
    lang: manifest.lang ?? query.lang ?? null,
    region: marketForTask(task, manifest),
    ruleVersion: String(run?.catalog_version ?? "unknown"),
    permissionScope: {
      outputs: manifest.outputs ?? ["archive"],
      datasets: manifest.datasets ?? null,
    },
    requestKey,
    window: [query.period1 ?? null, query.period2 ?? null],
  };
  return {
    key: createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32),
    market: marketForTask(task, manifest),
  };
}

function canonicalQueryFor(task: YahooTask): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(task.request.query ?? {})) {
    if (value === undefined) continue;
    out[key] = String(value);
  }
  return out;
}

export function claim(db: any, runId: string, task: YahooTask, nowMs: number, windowMs = 0): Lease | null {
  const now = nowMs;
  return withSqliteTransaction(db, () => {
    const { key, market } = workKey(db, runId, task);
    const requestKey = key;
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
    const completed = task.request.purpose === "stream" || task.dataset === "stream"
      ? null
      : db.prepare(
          `SELECT w.capture_id,w.digest,w.byte_length,w.fetched_at,w.content_type,w.http_status,w.error_text,w.redacted_paths_json,w.dynamic
           FROM yahoo_work_captures w
           JOIN yahoo_objects o ON o.digest = w.digest
           WHERE w.work_key = ? AND w.published = 1
           ORDER BY w.generation DESC LIMIT 1`
        ).get(key) as any;
    const fetchedAtMs = completed ? Date.parse(String(completed.fetched_at)) : NaN;
    const fresh = completed &&
      Number.isFinite(fetchedAtMs) &&
      fetchedAtMs <= now + 5_000 &&
      now - fetchedAtMs <= REUSE_TTL_MS;
    const generation = previous ? Number(previous.generation) + 1 : 1;
    const owner = randomUUID();
    const expiresAt = now + windowMs + 60_000;
    db.prepare(
      `INSERT INTO yahoo_work_claims
       (work_key,generation,owner,run_id,expires_at,claimed_at)
       VALUES (?,?,?,?,?,?)`
    ).run(key, generation, owner, runId, expiresAt, now);
    return {
      key, runId, market, owner, generation, expiresAt,
      ...(fresh ? {
        reuse: {
          captureId: String(completed.capture_id),
          digest: String(completed.digest),
          byteLength: Number(completed.byte_length),
          fetchedAt: String(completed.fetched_at),
          contentType: String(completed.content_type ?? "application/json"),
          status: Number(completed.http_status ?? 200),
          error: completed.error_text == null ? null : String(completed.error_text),
          redactedPaths: JSON.parse(String(completed.redacted_paths_json ?? "[]")),
          dynamic: Number(completed.dynamic ?? 0) !== 0,
        },
      } : {}),
    };
  });
}

export function release(db: any, lease: Lease, nowMs: number): void {
  db.prepare(
    "UPDATE yahoo_work_claims SET released_at = ? WHERE work_key = ? AND generation = ? AND owner = ? AND released_at IS NULL"
  ).run(nowMs, lease.key, lease.generation, lease.owner);
}

// Cookie, crumb, redirects and retries each have their own timeout. Only a
// live generation can extend its window before the next network operation.
export function renewForSend(db: any, lease: Lease, now: number, timeoutMs: number): void {
  if (lease.expiresAt > now + timeoutMs + 1000) return;
  const expiresAt = now + timeoutMs + 60_000;
  withSqliteTransaction(db, () => {
    assertCurrentLease(db, lease, now);
    db.prepare("UPDATE yahoo_work_claims SET expires_at=? WHERE work_key=? AND generation=? AND owner=?")
      .run(expiresAt, lease.key, lease.generation, lease.owner);
  });
  lease.expiresAt = expiresAt;
}

export function publish(
  db: any,
  lease: Lease,
  capture: Capture,
  children: YahooTask[],
  nowMs: number
): void {
  withSqliteTransaction(db, () => publishInTransaction(db, lease, capture, nowMs));
}

export function assertCurrentLease(db: any, lease: Lease, now: number): void {
  // Select the latest generation before checking expiry, even if the clock
  // moved backwards or a newer claimant has already released the work.
  const row = db.prepare(
    `SELECT generation,owner,run_id,released_at,expires_at FROM yahoo_work_claims
     WHERE work_key=? ORDER BY generation DESC LIMIT 1`
  ).get(lease.key);
  if (!row || row.generation !== lease.generation || row.owner !== lease.owner ||
      row.run_id !== lease.runId || row.released_at != null || row.expires_at <= now) {
    throw new Error(`STALE_LEASE: ${lease.key}/${lease.generation}`);
  }
}

export function publishInTransaction(db: any, lease: Lease, capture: Capture, now: number): void {
  assertCurrentLease(db, lease, now);
  db.prepare(
    `INSERT OR REPLACE INTO yahoo_work_captures
     (work_key,generation,capture_id,digest,byte_length,body_text,fetched_at,published,active_consumers,created_at,
      content_type,http_status,error_text,redacted_paths_json,dynamic)
     VALUES (?,?,?,?,?,?,?,1,1,?,?,?,?,?,?)`
  ).run(
    lease.key,
    lease.generation,
    capture.id,
    capture.digest,
    capture.byteLength,
    null,
    capture.fetchedAt,
    new Date(now).toISOString(),
    capture.contentType,
    capture.status,
    capture.error,
    JSON.stringify(capture.redactedPaths),
    capture.dynamic ? 1 : 0
  );
  db.prepare(
    `INSERT OR REPLACE INTO yahoo_work_consumers (work_key,run_id,task_key,generation,published_at)
     VALUES (?,?,?,?,?)`
  ).run(lease.key, lease.runId ?? "unknown", capture.taskKey, lease.generation, now);
  db.prepare(
    "UPDATE yahoo_work_claims SET released_at = ? WHERE work_key = ? AND generation = ?"
  ).run(now, lease.key, lease.generation);
}
