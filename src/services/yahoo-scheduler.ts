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
    const background = eligible.filter((job) => job.background)
      .sort((a, b) => a.queuedAt - b.queuedAt || a.priority - b.priority || a.layer - b.layer);
    const backgroundIndex = Math.floor(slot / SLOTS_PER_WORKER) - 1;
    if (background.length) return background[backgroundIndex % background.length] ?? background[0];
  }
  return interactive(eligible) ?? oldestBackground(eligible);
}

export async function tick(nowMs: number, signal?: AbortSignal, runId?: string): Promise<string | null> {
  if (signal?.aborted) return null;
  const db = await sqliteDatabase();
  // Select a bounded set from each layer, so a large directory cannot keep
  // financial and short-retention jobs out of the scheduling window.
  const rows = [0, 1, 2, 3, 4].flatMap(layer => db.prepare(
    `SELECT t.task_key,t.layer,t.dataset,t.scope_key,t.query_json,t.updated_at,r.started_at,r.manifest_json,r.retry_at_ms,
            r.catalog_version,h.retry_at_ms host_retry_at_ms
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
      ...(layer === 4 ? { until: nowMs + 1000 * Number(manifest.streamSeconds ?? 0) } : {}),
    };
  });
  return withSqliteTransaction(db, () => {
    const state = db.prepare("SELECT slot FROM yahoo_scheduler_state WHERE id = 1").get() as any;
    const slot = Number(state?.slot ?? 0) + 1;
    const job = choose(jobs, slot, nowMs);
    if (!job) return null;
    const calendarVersion = String(rows.find((row) => String(row.task_key) === job.id)?.catalog_version ?? "unknown");
    db.prepare(
      `INSERT INTO yahoo_scheduler_state
       (id,slot,last_job_id,last_market,last_layer,last_priority,last_due_at,last_until,last_calendar_version,updated_at)
       VALUES (1,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
       ON CONFLICT(id) DO UPDATE SET
         slot=excluded.slot,last_job_id=excluded.last_job_id,last_market=excluded.last_market,
         last_layer=excluded.last_layer,last_priority=excluded.last_priority,last_due_at=excluded.last_due_at,
         last_until=excluded.last_until,last_calendar_version=excluded.last_calendar_version,updated_at=CURRENT_TIMESTAMP`
    ).run(slot, job.id, job.market, job.layer, job.priority, job.dueAt, job.until ?? null, calendarVersion);
    return job.id;
  });
}
