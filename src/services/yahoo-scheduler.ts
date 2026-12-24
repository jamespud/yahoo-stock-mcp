import { sqliteDatabase } from "../storage/sqlite.js";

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

export function choose(jobs: Job[], slot: number, nowMs: number): Job | null {
  const eligible = jobs.filter((job) => job.dueAt <= nowMs && (job.until === undefined || job.until > nowMs));
  if (!eligible.length) return null;
  const ordered = [...eligible].sort((a, b) => a.queuedAt - b.queuedAt || a.priority - b.priority);
  const index = Math.floor((slot - 1) / SLOTS_PER_WORKER);
  return ordered[index] ?? ordered[ordered.length - 1];
}

export async function tick(nowMs: number, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return null;
  const db = await sqliteDatabase();
  const row = db.prepare(
    `SELECT task_key FROM yahoo_tasks
     WHERE status = 'pending'
     ORDER BY updated_at ASC, task_key ASC LIMIT 1`
  ).get();
  if (!row) return null;
  if (signal.aborted) return null;
  return String(row.task_key);
}
