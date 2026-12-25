import { sqliteDatabase, withSqliteTransaction } from "../storage/sqlite.js";

export interface Job {
  id: string;
  market: string;
  layer: 0 | 1 | 2 | 3 | 4;
  dueAt: number;
  priority: number;
  queuedAt: number;
  background: boolean;
  until?: number;
}

const SLOTS_PER_WORKER = 10;

export function backgroundTurn(db: any, runId: string, nowMs: number): boolean {
  const slot = Number(db.prepare("SELECT slot FROM yahoo_scheduler_state WHERE id=1").get().slot) + 1;
  return slot % SLOTS_PER_WORKER === 0 && !!nextDispatch(db, nowMs, runId)?.background;
}

function oldestBackground(jobs: Job[]): Job | null {
  const background = jobs.filter((job) => job.background).sort((a, b) => a.queuedAt - b.queuedAt || a.priority - b.priority || a.layer - b.layer);
  return background[0] ?? null;
}

function interactive(jobs: Job[]): Job | null {
  const foreground = jobs.filter((job) => !job.background).sort((a, b) => {
    const expiryA = a.until ?? Number.MAX_SAFE_INTEGER;
    const expiryB = b.until ?? Number.MAX_SAFE_INTEGER;
    return a.priority - b.priority || expiryA - expiryB || a.layer - b.layer || a.dueAt - b.dueAt || a.queuedAt - b.queuedAt;
  });
  return foreground[0] ?? null;
}

export function choose(jobs: Job[], slot: number, nowMs: number): Job | null {
  if (!Number.isInteger(slot) || slot < 1) return null;
  const eligible = jobs.filter((job) => job.dueAt <= nowMs && (job.until === undefined || job.until > nowMs));
  if (!eligible.length) return null;
  if (slot % SLOTS_PER_WORKER === 0) {
    const background = oldestBackground(eligible);
    if (background) return background;
  }
  return interactive(eligible) ?? oldestBackground(eligible);
}

export interface Dispatch extends Job {
  calendarVersion: string;
}

export function streamDeadline(startedAt: string, seconds: number): number {
  return Date.parse(startedAt) + seconds * 1000;
}

// Selection is advisory. Local expansion, cache hits and failed reservations
// must never consume the background worker's turn.
export function nextDispatch(db: any, nowMs: number, runId?: string): Dispatch | null {
  // Select a bounded set from each layer, so a large directory cannot keep
  // financial and short-retention jobs out of the scheduling window.
  const rows = [0, 1, 2, 3, 4].flatMap(layer => db.prepare(
    `SELECT t.task_key,t.layer,t.dataset,t.scope_key,t.query_json,t.updated_at,r.started_at,r.manifest_json,r.retry_at_ms,
            r.calendar_json,h.retry_at_ms host_retry_at_ms
     FROM yahoo_tasks t JOIN yahoo_runs r ON r.id = t.run_id
     LEFT JOIN yahoo_host_retry_at h ON h.host = t.host
     LEFT JOIN yahoo_host_retry_at cooldown ON cooldown.host=t.retry_host
     WHERE COALESCE(cooldown.retry_at_ms,0)<=? AND t.status = 'pending' AND t.layer=? AND (h.retry_at_ms IS NULL OR h.retry_at_ms <= ?)
       AND r.retry_at_ms <= ? AND r.status IN ('running','paused')
       ${runId ? "AND t.run_id=?" : ""}
     ORDER BY t.updated_at, t.rowid LIMIT 16`
  ).all(nowMs, layer, nowMs, nowMs, ...(runId ? [runId] : []))) as any[];
  if (!rows.length) return null;
  const jobs: Job[] = rows.map((row: any) => {
    const layer = Number(row.layer) as Job["layer"];
    const queuedAt = Math.min(nowMs, Date.parse(String(row.updated_at).replace(" ", "T")+"Z") || nowMs);
    const dueAt = Math.max(queuedAt, Number(row.retry_at_ms ?? 0), Number(row.host_retry_at_ms ?? 0));
    const scope = String(row.scope_key);
    let priority = 100;
    let manifest: Record<string, any> = {};
    try {
      const parsed = JSON.parse(String(row.manifest_json ?? "{}"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) manifest = parsed;
      priority = Number.isInteger(manifest.priority) ? Number(manifest.priority) : 100;
    } catch { /* malformed manifests are handled by the run executor */ }
    let query: Record<string, any> = {};
    try {
      const parsed = JSON.parse(String(row.query_json ?? "{}"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) query = parsed;
    } catch { /* malformed query metadata falls back to the manifest */ }
    const market = String(
      /^(?:market|universe|probe):([^:]+)/.exec(scope)?.[1] ??
      query.region ?? query.market ?? manifest.regions?.[0] ?? "GLOBAL"
    ).toUpperCase();
    return {
      id: String(row.task_key),
      market,
      layer,
      dueAt,
      priority,
      queuedAt,
      background: layer === 2 || layer === 3,
      ...(layer === 4 ? { until: streamDeadline(row.started_at, Number(manifest.streamSeconds ?? 0)) } : {}),
    };
  });
  const state = db.prepare("SELECT slot FROM yahoo_scheduler_state WHERE id=1").get();
  const job = choose(jobs, Number(state.slot) + 1, nowMs);
  if (!job) return null;
  const calendar = JSON.parse(rows.find(row => row.task_key === job.id)?.calendar_json ?? "{}");
  return { ...job, calendarVersion: calendar.versions?.[job.market] ?? "unknown" };
}

export function recordDispatch(db: any, job: Dispatch, count = 1): void {
  db.prepare(`UPDATE yahoo_scheduler_state SET slot=slot+?,last_job_id=?,last_market=?,last_layer=?,
    last_priority=?,last_due_at=?,last_until=?,last_calendar_version=?,updated_at=CURRENT_TIMESTAMP WHERE id=1`)
    .run(count, job.id, job.market, job.layer, job.priority, job.dueAt, job.until ?? null, job.calendarVersion);
}

// Standalone workers take one slot. The acquisition executor records each
// actual HTTP send separately, including auth, redirects and retries.
export async function tick(nowMs: number, signal?: AbortSignal, runId?: string): Promise<string | null> {
  if (signal?.aborted) return null;
  const db = await sqliteDatabase();
  return withSqliteTransaction(db, () => {
    const job = nextDispatch(db, nowMs, runId);
    if (!job) return null;
    recordDispatch(db, job);
    return job.id;
  });
}
