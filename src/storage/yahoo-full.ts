import { seriesTasks, taskLayer, applyScopeFilters, needsSeriesPlan, usesSeriesCatalog } from "../providers/yahoo-catalog.js";
import type { FieldCatalog } from "../providers/yahoo-series.js";
import { YAHOO_ALL_FINANCIAL_KEYS } from "../providers/yahoo-financial-catalog.js";
import { currentCatalog, keysDue, writeSnapshot, recordTemplate, type TemplateEvidence } from "./yahoo-registry.js";
import { recordSeries, type SeriesPage } from "../services/yahoo-backfill.js";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sqliteDatabase, withSqliteTransaction } from "./sqlite.js";
import type {
  Capture,
  Coverage,
  Leaf,
  Manifest,
  TaskStatus,
  YahooTask,
  YahooRequestSpec,
} from "../providers/yahoo-contracts.js";
import { canonicalQuery, validateJsonPointer } from "../providers/yahoo-contracts.js";
import { sanitizeYahooQuery, sanitizeYahooBody, parseJsonExact, readJsonPointer, serializeJsonExact, flattenResponseText } from "../providers/yahoo-transport.js";
import { assertCurrentLease, publishInTransaction, type Lease } from "./yahoo-work.js";
import { extendInTransaction, settleAttemptInTransaction } from "./yahoo-budget.js";
import { defaultObjectRoot, isDiscovery, readBody, publishObject, registerObject, scanBody } from "./yahoo-objects.js";

function dbNow(): string {
  return new Date().toISOString();
}

export interface YahooRunRow {
  id: string;
  manifest: Manifest;
  catalogVersion: string;
  status: string;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  maxRequests: number | null;
  requestsUsed: number;
  maxBytes: number | null;
  bytesUsed: number;
  error: string | null;
}

function mapRun(row: any): YahooRunRow {
  return {
    id: String(row.id),
    manifest: JSON.parse(String(row.manifest_json)),
    catalogVersion: String(row.catalog_version),
    status: String(row.status),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
    maxRequests: row.max_requests == null ? null : Number(row.max_requests),
    requestsUsed: Number(row.requests_used),
    maxBytes: row.max_bytes == null ? null : Number(row.max_bytes),
    bytesUsed: Number(row.bytes_used),
    error: row.error == null ? null : String(row.error),
  };
}

function mapTask(row: any): YahooTask {
  return {
    taskKey: String(row.task_key),
    parentKey: row.parent_key == null ? null : String(row.parent_key),
    dataset: String(row.dataset),
    scopeKey: String(row.scope_key),
    variant: String(row.variant),
    request: {
      host: String(row.host),
      method: row.method === "POST" ? "POST" : "GET",
      path: String(row.path),
      query: JSON.parse(String(row.query_json)),
      body: row.body_text == null ? undefined : JSON.parse(String(row.body_text)),
      purpose: row.dataset === "discovery-page"
        ? "discovery-page"
        : row.dataset === "discovery-asset"
          ? "discovery-asset"
          : "business",
      persistBody: row.dataset !== "discovery-page" && row.dataset !== "discovery-asset",
    },
    status: String(row.status) as TaskStatus,
    attempts: Number(row.attempts),
    terminal: row.terminal == null ? null : String(row.terminal),
    issue: row.issue == null ? null : String(row.issue),
    dynamic: Number(row.dynamic) !== 0,
  };
}

const statementKeys = new Set(YAHOO_ALL_FINANCIAL_KEYS);

function pinSeriesPlan(db: any, runId: string, symbol: string, keys: string[]) {
  const save = db.prepare("INSERT OR IGNORE INTO yahoo_series_plan(run_id,symbol,series_key) VALUES (?,?,?)");
  for (const key of keys) {
    if (!statementKeys.has(key)) save.run(runId, symbol.toUpperCase(), key);
  }
}

interface NewRun {
  manifest: Manifest;
  catalogVersion: string;
  tasks: YahooTask[];
  now?: string;
  fields?: FieldCatalog;
  plannedSeries?: ReadonlyMap<string, string[]>;
  workSnapshot?: string;
  calendar?: object;
  stock?: import("../services/yahoo-full.service.js").StockPlan;
}

export function insertYahooRun(db: any, id: string, input: NewRun) {
  const now = input.now ?? dbNow();
  db.prepare(
    `INSERT INTO yahoo_runs
     (id, manifest_json, catalog_version, status, started_at, updated_at, max_requests, max_bytes, work_snapshot)
     VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)`
  ).run(
    id,
    JSON.stringify(input.manifest),
    input.catalogVersion,
    now,
    now,
    input.manifest.maxRequests ?? null,
    input.manifest.maxBytes ?? null,
    input.workSnapshot ?? null
  );
  const mutable = input.tasks.some(usesSeriesCatalog);
  if (input.fields && !mutable && !needsSeriesPlan(input.manifest)) {
    // Bind the historical fields view to the exact catalog, including all
    // discovered aliases. Only the first immutable run materializes the rows.
    const digest = createHash("sha256").update(JSON.stringify([input.catalogVersion, ...input.fields.values()])).digest("hex");
    const source = db.prepare("SELECT id FROM yahoo_runs WHERE field_digest=?").get(digest);
    if (source) {
      db.prepare("UPDATE yahoo_runs SET field_source=? WHERE id=?").run(source.id, id);
    } else {
      writeSnapshot(db, id, input.fields);
      db.prepare("UPDATE yahoo_runs SET field_digest=? WHERE id=?").run(digest, id);
    }
  } else if (input.fields || mutable || input.tasks.some(t => t.dataset === "symbol-seed")) {
    const fields = input.fields ?? currentCatalog(db, input.manifest.strategy);
    writeSnapshot(db, id, fields);
    const keys = [...fields.keys()];
    for (const symbol of input.manifest.symbols ?? []) {
      const due = input.plannedSeries?.get(symbol) ?? (input.manifest.strategy === "incremental"
        ? keysDue(db, symbol.toUpperCase(), keys, Date.parse(now)) : keys);
      pinSeriesPlan(db, id, symbol, due);
    }
  }
  const registration = input.stock?.register;
  if (registration) {
    db.prepare("INSERT INTO yahoo_stock_refresh(run_id,symbol,full_sync,intraday,instrument_id) VALUES(?,?,?,?,?)")
      .run(id, registration.symbol, Number(!!input.stock?.full), input.stock?.intraday ?? null, registration.id);
  }
  if (input.calendar) db.prepare("UPDATE yahoo_runs SET calendar_json=? WHERE id=?").run(JSON.stringify(input.calendar),id);
  insertTasks(db, id, input.tasks);
}

export async function createYahooRun(input: NewRun, onPlanned?: (id: string) => void): Promise<YahooRunRow> {
  const db = await sqliteDatabase();
  const id = randomUUID();
  withSqliteTransaction(db, () => {
    insertYahooRun(db, id, input);
    onPlanned?.(id);
  });
  return getYahooRun(id);
}

function insertTasks(db: any, runId: string, tasks: YahooTask[]): void {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO yahoo_tasks
     (run_id, task_key, parent_key, dataset, scope_key, variant, method, host, path, query_json, body_text,
      status, attempts, terminal, issue, dynamic, layer, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
  );
  for (const task of tasks) {
    stmt.run(
      runId,
      task.taskKey,
      task.parentKey ?? null,
      task.dataset,
      task.scopeKey,
      task.variant,
      task.request.method,
      task.request.host,
      task.request.path,
      JSON.stringify(sanitizeYahooQuery(task.request.query)),
      sanitizeYahooBody(task.request.body),
      task.status,
      task.attempts,
      task.terminal ?? null,
      task.issue ?? null,
      task.dynamic ? 1 : 0,
      taskLayer(task)
    );
  }
}

export async function addYahooTasks(runId: string, tasks: YahooTask[], plan?: { symbol: string; keys: string[] }): Promise<number> {
  if (tasks.length === 0) return 0;
  const db = await sqliteDatabase();
  let inserted = 0;
  withSqliteTransaction(db, () => {
    const before = Number(db.prepare("SELECT COUNT(*) c FROM yahoo_tasks WHERE run_id = ?").get(runId).c);
    if (plan?.keys.length) pinSeriesPlan(db, runId, plan.symbol, plan.keys);
    insertTasks(db, runId, tasks);
    const after = Number(db.prepare("SELECT COUNT(*) c FROM yahoo_tasks WHERE run_id = ?").get(runId).c);
    inserted = after - before;
  });
  return inserted;
}

export async function getYahooRun(runId: string): Promise<YahooRunRow> {
  const db = await sqliteDatabase();
  const row = db.prepare("SELECT * FROM yahoo_runs WHERE id = ?").get(runId);
  if (!row) throw new Error(`yahoo run not found: ${runId}`);
  return mapRun(row);
}

function processStartTicks(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    // Field 22 in /proc/<pid>/stat. The parenthesized name may contain spaces and ')'.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

function ownerIsAlive(pid: number, startTicks: string | null): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    // Permission errors do not establish that the process is gone.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
  const current = processStartTicks(pid);
  return startTicks == null || current == null || current === startTicks;
}

// The local SQLite database and all runners share a PID namespace. No timeout
// can revoke a live owner's claim during a stream or a long Retry-After wait.
export async function acquireYahooRun(runId: string): Promise<string> {
  const db = await sqliteDatabase();
  return withSqliteTransaction(db, () => {
    const row = db.prepare("SELECT owner_pid, owner_start_ticks FROM yahoo_runs WHERE id = ?").get(runId);
    if (!row) throw new Error(`yahoo run not found: ${runId}`);
    if (row.owner_pid != null && ownerIsAlive(row.owner_pid, row.owner_start_ticks)) {
      throw new Error(`yahoo run already in progress: ${runId}`);
    }
    if (row.owner_pid != null) {
      db.prepare("UPDATE yahoo_work_claims SET released_at=? WHERE run_id=? AND released_at IS NULL")
        .run(Date.now(),runId);
    }
    const owner = randomUUID();
    db.prepare("UPDATE yahoo_runs SET owner_pid = ?, owner_start_ticks = ?, owner_token = ? WHERE id = ?")
      .run(process.pid, processStartTicks(process.pid), owner, runId);
    return owner;
  });
}

export async function releaseYahooRun(runId: string, owner: string): Promise<void> {
  const db = await sqliteDatabase();
  withSqliteTransaction(db, () => {
    const released = db.prepare(`UPDATE yahoo_runs SET owner_pid = NULL, owner_start_ticks = NULL, owner_token = NULL
              WHERE id = ? AND owner_token = ?`).run(runId, owner);
    if (released.changes) {
      db.prepare("UPDATE yahoo_work_claims SET released_at=? WHERE run_id=? AND released_at IS NULL")
        .run(Date.now(),runId);
    }
  });
}

export async function setYahooRetryAt(runId: string, retryAtMs: number): Promise<void> {
  if (!Number.isSafeInteger(retryAtMs) || retryAtMs < 0) throw new Error("invalid yahoo retry timestamp");
  const db = await sqliteDatabase();
  const result = db.prepare("UPDATE yahoo_runs SET retry_at_ms = ? WHERE id = ?").run(retryAtMs, runId);
  if (!result.changes) throw new Error(`yahoo run not found: ${runId}`);
}

export async function getYahooRetryAt(runId: string): Promise<number> {
  const db = await sqliteDatabase();
  const row = db.prepare("SELECT retry_at_ms FROM yahoo_runs WHERE id = ?").get(runId);
  if (!row) throw new Error(`yahoo run not found: ${runId}`);
  return Number(row.retry_at_ms);
}

export async function setYahooHostRetryAt(host: string, retryAtMs: number): Promise<void> {
  if (!host.trim()) throw new Error("yahoo host is required");
  if (!Number.isSafeInteger(retryAtMs) || retryAtMs < 0) throw new Error("invalid yahoo host retry timestamp");
  const db = await sqliteDatabase();
  db.prepare(
    `INSERT INTO yahoo_host_retry_at(host,retry_at_ms) VALUES (?,?)
     ON CONFLICT(host) DO UPDATE SET retry_at_ms=MAX(retry_at_ms,excluded.retry_at_ms)`
  ).run(host, retryAtMs);
}

export async function getYahooHostRetryAt(host: string): Promise<number> {
  const db = await sqliteDatabase();
  const row = db.prepare("SELECT retry_at_ms FROM yahoo_host_retry_at WHERE host = ?").get(host);
  return Number(row?.retry_at_ms ?? 0);
}

export async function getYahooRunRetryAt(runId: string): Promise<number> {
  const db = await sqliteDatabase();
  const run = db.prepare("SELECT retry_at_ms FROM yahoo_runs WHERE id = ?").get(runId) as any;
  if (!run) throw new Error(`yahoo run not found: ${runId}`);
  const host = db.prepare(
    `SELECT MIN(h.retry_at_ms) retry_at_ms
     FROM yahoo_tasks t JOIN yahoo_host_retry_at h ON h.host IN (t.host,t.retry_host)
     WHERE t.run_id = ? AND t.status = 'pending' AND h.retry_at_ms > 0`
  ).get(runId) as any;
  return Math.max(Number(run.retry_at_ms ?? 0), Number(host?.retry_at_ms ?? 0));
}

export async function latestYahooRun(): Promise<YahooRunRow | null> {
  const db = await sqliteDatabase();
  const row = db.prepare("SELECT * FROM yahoo_runs ORDER BY started_at DESC, id DESC LIMIT 1").get();
  return row ? mapRun(row) : null;
}

export async function listYahooTasks(
  runId: string,
  filter: { statuses?: TaskStatus[]; datasets?: string[]; limit?: number; runnableAt?: number; taskKey?: string } = {}
): Promise<YahooTask[]> {
  const db = await sqliteDatabase();
  const where = ["run_id = ?"];
  const params: any[] = [runId];
  if (filter.statuses?.length) {
    where.push(`status IN (${filter.statuses.map(() => "?").join(",")})`);
    params.push(...filter.statuses);
  }
  if (filter.datasets?.length) {
    where.push(`dataset IN (${filter.datasets.map(() => "?").join(",")})`);
    params.push(...filter.datasets);
  }
  if (filter.taskKey) {
    where.push("task_key = ?");
    params.push(filter.taskKey);
  }
  if (filter.runnableAt !== undefined) {
    where.push(`NOT EXISTS (SELECT 1 FROM yahoo_host_retry_at h WHERE h.host IN (yahoo_tasks.host,yahoo_tasks.retry_host) AND h.retry_at_ms > ?)`);
    params.push(filter.runnableAt);
  }
  const limit = Math.max(1, Math.min(10_000, filter.limit ?? 10_000));
  const rows = db.prepare(
    `SELECT * FROM yahoo_tasks WHERE ${where.join(" AND ")}
     ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,
       CASE dataset
         WHEN 'quote' THEN 0
         WHEN 'summary' THEN 1
         WHEN 'statements' THEN CASE WHEN variant LIKE 'single:trailing%' THEN 17 ELSE 2 END
         WHEN 'series' THEN CASE WHEN variant LIKE 'history:%' THEN 4 ELSE 3 END
         WHEN 'chart' THEN 4
         WHEN 'options' THEN 4
         WHEN 'stream' THEN 5
         WHEN 'search' THEN 6
         WHEN 'calendar' THEN 7
         WHEN 'lookup' THEN 8
         WHEN 'peers' THEN 9
         WHEN 'insights' THEN 10
         WHEN 'extensions' THEN 11
         WHEN 'discovery-page' THEN 12
         WHEN 'discovery-asset' THEN 13
         WHEN 'market' THEN 14
         WHEN 'taxonomy' THEN 15
         WHEN 'screener' THEN 20
         WHEN 'symbol-seed' THEN 25
         ELSE 16
       END,
       dynamic ASC, scope_key, variant, task_key LIMIT ?`
  ).all(...params, limit);
  return rows.map(mapTask);
}

export async function updateYahooTask(
  runId: string,
  taskKey: string,
  patch: { status: TaskStatus; terminal?: string | null; issue?: string | null; attemptsDelta?: number }
): Promise<void> {
  const db = await sqliteDatabase();
  db.prepare(
    `UPDATE yahoo_tasks SET status = ?, terminal = ?, issue = ?,
       attempts = attempts + ?, updated_at = CURRENT_TIMESTAMP
     WHERE run_id = ? AND task_key = ?`
  ).run(
    patch.status,
    patch.terminal ?? null,
    patch.issue ?? null,
    patch.attemptsDelta ?? 0,
    runId,
    taskKey
  );
}

/** Reserve each attempt before I/O, including auth and retries. A crash may
 * consume a slot, but can never silently restore an already sent request. */
export async function yahooRequestCounter(runId: string, owner: string) {
  const db = await sqliteDatabase();
  const debit = db.prepare(`UPDATE yahoo_runs SET requests_used=requests_used+1,updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND owner_token=? AND (max_requests IS NULL OR requests_used<max_requests)`);
  const attempt = db.prepare(`UPDATE yahoo_tasks SET attempts=attempts+1,updated_at=CURRENT_TIMESTAMP
    WHERE run_id=? AND task_key=? AND status='pending'`);
  return (task: YahooTask) => withSqliteTransaction(db, () => {
    if (!debit.run(runId,owner).changes) throw new Error("YAHOO_REQUEST_BUDGET_EXHAUSTED");
    if (!attempt.run(runId,task.taskKey).changes) throw new Error("Yahoo task no longer pending");
  });
}

export async function saveYahooCapture(input: {
  runId: string;
  task: YahooTask;
  capture: Capture;
  status: TaskStatus;
  terminal: string;
  issue?: string | null;
  attemptCount?: number;
  accountBytes?: boolean;
  lease?: Lease;
  attemptIds?: string[];
  now?: () => number;
  onCommit?: () => void;
  children?: YahooTask[];
  seriesPage?: SeriesPage;
  template?: TemplateEvidence;
}): Promise<void> {
  const db = await sqliteDatabase();
  const { runId, task } = input;
  const leaves: Leaf[] = input.capture.leaves ?? [];
  const objectRoot = defaultObjectRoot();
  const storedBytes = Buffer.byteLength(input.capture.bodyText, "utf8");
  if ((isDiscovery(task.dataset) || isDiscovery(task.request.purpose ?? "") || isDiscovery(input.capture.dataset)) &&
      (storedBytes || leaves.length || !isDiscovery(input.capture.dataset))) {
    throw new Error("discovery capture must retain only stripped evidence");
  }
  withSqliteTransaction(db, () => {
    // Reuse shares response bytes. Each consumer still needs an immutable
    // journal entry, including when both consumers belong to the same run.
    const collision = db.prepare("SELECT 1 FROM yahoo_captures WHERE run_id=? AND id=?").get(runId, input.capture.id);
    const capture = { ...input.capture };
    if (collision) capture.id = randomUUID().replaceAll("-", "");
    if (input.lease) {
      const attempts = input.attemptIds ?? [];
      const last = attempts.at(-1);
      if (last && !extendInTransaction(db, last, storedBytes)) {
        throw new Error("YAHOO_BYTE_BUDGET_EXHAUSTED");
      }
      for (const id of attempts) {
        settleAttemptInTransaction(db, id, id === last ? storedBytes : 0);
      }
      assertCurrentLease(db, input.lease, (input.now ?? Date.now)());
    }
    const objectRef = publishObject(objectRoot, capture, db);
    const evidenceOnly = isDiscovery(capture.dataset) || (capture.status === 0 && !storedBytes && capture.error != null);
    if (!evidenceOnly) {
      capture.byteLength = objectRef.bytes;
      capture.digest = objectRef.digest;
    }
    registerObject(db, objectRef, objectRoot, new Date().toISOString());
    if (input.lease) publishInTransaction(db, input.lease, capture, (input.now ?? Date.now)());
    input.onCommit?.();
    db.prepare(
      `INSERT INTO yahoo_captures
       (run_id, id, task_key, dataset, scope_key, variant, method, host, path, query_json, request_body,
        fetched_at, http_status, content_type, byte_length, digest, body_text, redacted_paths_json,
        dynamic, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      runId,
      capture.id,
      task.taskKey,
      capture.dataset,
      capture.scopeKey,
      capture.variant,
      capture.method,
      capture.host,
      capture.path,
      JSON.stringify(canonicalQuery({ ...capture.query })),
      capture.body,
      capture.fetchedAt,
      capture.status,
      capture.contentType,
      capture.byteLength,
      capture.digest,
      "",
      JSON.stringify(capture.redactedPaths),
      capture.dynamic ? 1 : 0,
      capture.error
    );
    const nextCommit = Number(db.prepare(
      "SELECT COALESCE(MAX(commit_index),0) + 1 AS seq FROM yahoo_capture_refs WHERE run_id = ?"
    ).get(runId).seq);
    db.prepare(
      `INSERT INTO yahoo_capture_refs
       (run_id,capture_id,object_digest,leaf_count,commit_index,created_at)
       VALUES (?,?,?,?,?,?)`
    ).run(runId, capture.id, objectRef.digest, leaves.length, nextCommit, new Date().toISOString());
    db.prepare(
      `UPDATE yahoo_tasks SET status = ?, terminal = ?, issue = ?,
        attempts = attempts + ?, updated_at = CURRENT_TIMESTAMP
       WHERE run_id = ? AND task_key = ?`
    ).run(
      input.status,
      input.terminal,
      input.issue ?? null,
      input.attemptCount ?? 1,
      runId,
      task.taskKey
    );
    const accountedRequests = input.attemptCount ?? 1;
    const accountedBytes = input.accountBytes === false ? 0 : storedBytes;
    db.prepare(
      `UPDATE yahoo_runs SET requests_used = requests_used + ?, bytes_used = bytes_used + ?,
        updated_at = CURRENT_TIMESTAMP WHERE id = ?`
    ).run(accountedRequests, accountedBytes, runId);
    if (input.children?.length) insertTasks(db, runId, input.children);
    if (input.template || input.seriesPage) {
      const run=mapRun(db.prepare("SELECT * FROM yahoo_runs WHERE id=?").get(runId));
      if (input.template) {
        const keys=recordTemplate(db,runId,capture,input.template);
        if (keys.length) {
          const scopes=db.prepare("SELECT DISTINCT scope_key FROM yahoo_tasks WHERE run_id=? AND scope_key LIKE 'symbol:%'").all(runId);
          for (const row of scopes) {
            const probes=seriesTasks(row.scope_key.slice(7),keys,Date.parse(run.startedAt),"new:"+task.taskKey.slice(0,12),task.taskKey);
            insertTasks(db,runId,applyScopeFilters(probes,run.manifest));
          }
        }
      }
      if (input.seriesPage) {
        const history=recordSeries(db,runId,task,capture,input.seriesPage,run.manifest);
        if (history.length) insertTasks(db,runId,applyScopeFilters(history,run.manifest));
      }
    }
    refreshCoverage(db, runId, task.scopeKey, task.dataset, task.variant);
  });
}

function refreshCoverage(db: any, runId: string, scopeKey: string, dataset: string, variant: string): void {
  const captureAgg: any = db.prepare(
    `SELECT COUNT(*) capture_count, COALESCE(SUM(byte_length),0) bytes,
            MIN(fetched_at) earliest, MAX(fetched_at) latest,
            MAX(CASE WHEN http_status BETWEEN 200 AND 299 THEN fetched_at END) last_success_at
     FROM yahoo_captures WHERE run_id = ? AND scope_key = ? AND dataset = ? AND variant = ?`
  ).get(runId, scopeKey, dataset, variant);
  const leafAgg: any = db.prepare(
    `SELECT COALESCE(SUM(r.leaf_count),0) leaf_count
     FROM yahoo_captures c
     JOIN yahoo_capture_refs r ON r.run_id = c.run_id AND r.capture_id = c.id
     WHERE c.run_id = ? AND c.scope_key = ? AND c.dataset = ? AND c.variant = ?`
  ).get(runId, scopeKey, dataset, variant);
  const taskRows: any[] = db.prepare(
    `SELECT status, attempts, issue FROM yahoo_tasks
     WHERE run_id = ? AND scope_key = ? AND dataset = ? AND variant = ?`
  ).all(runId, scopeKey, dataset, variant);
  const status = aggregateStatus(taskRows.map((r) => String(r.status)));
  const requestCount = taskRows.reduce((n, r) => n + Number(r.attempts ?? 0), 0);
  const issues = [...new Set(taskRows.map((r) => r.issue).filter(Boolean).map(String))];
  db.prepare(
    `INSERT INTO yahoo_coverage
     (run_id, scope_key, dataset, variant, status, request_count, capture_count, bytes, leaf_count,
      earliest, latest, issues_json, last_success_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(run_id, scope_key, dataset, variant) DO UPDATE SET
       status = excluded.status, request_count = excluded.request_count,
       capture_count = excluded.capture_count, bytes = excluded.bytes, leaf_count = excluded.leaf_count,
       earliest = excluded.earliest, latest = excluded.latest, issues_json = excluded.issues_json,
       last_success_at = excluded.last_success_at, updated_at = CURRENT_TIMESTAMP`
  ).run(
    runId,
    scopeKey,
    dataset,
    variant,
    status,
    requestCount,
    Number(captureAgg.capture_count ?? 0),
    Number(captureAgg.bytes ?? 0),
    Number(leafAgg.leaf_count ?? 0),
    captureAgg.earliest ?? null,
    captureAgg.latest ?? null,
    JSON.stringify(issues),
    captureAgg.last_success_at ?? null
  );
}

function aggregateStatus(statuses: string[]): TaskStatus {
  if (statuses.length === 0) return "pending";
  if (statuses.some((s) => s === "paused")) return "paused";
  if (statuses.some((s) => s === "running" || s === "pending")) return "running";
  if (statuses.every((s) => s === "complete")) return "complete";
  if (statuses.some((s) => s === "complete")) {
    if (statuses.some((s) => s === "failed")) return "failed";
    return "limited";
  }
  if (statuses.every((s) => s === "restricted")) return "restricted";
  if (statuses.every((s) => s === "limited" || s === "unprobed")) return "limited";
  return "failed";
}

export async function finishYahooRun(
  runId: string,
  status: "success" | "partial" | "paused" | "failed" | "cancelled",
  error?: string | null,
  retryAtMs = 0
): Promise<void> {
  const db = await sqliteDatabase();
  db.prepare(
    `UPDATE yahoo_runs SET status = ?, finished_at = CASE WHEN ? IN ('success','partial','failed','cancelled') THEN ? ELSE NULL END,
       updated_at = ?, error = COALESCE(?, error), retry_at_ms = MAX(retry_at_ms, ?) WHERE id = ?`
  ).run(status, status, dbNow(), dbNow(), error ?? null, retryAtMs, runId);
}

export async function readYahooIssues(runId: string): Promise<string[]> {
  const db = await sqliteDatabase();
  return db.prepare(`SELECT issue FROM yahoo_tasks WHERE run_id=? AND issue IS NOT NULL
    GROUP BY issue ORDER BY MAX(status='failed') DESC, issue LIMIT 100`).all(runId)
    .map((row: {issue: string}) => row.issue);
}

export async function readYahooCoverage(filter: {
  runId?: string;
  dataset?: string;
  scopeKey?: string;
  status?: string;
  limit?: number;
  offset?: number;
}): Promise<Coverage[]> {
  const db = await sqliteDatabase();
  let runId = filter.runId;
  if (!runId) {
    const latest = db.prepare("SELECT id FROM yahoo_runs ORDER BY started_at DESC, id DESC LIMIT 1").get();
    if (!latest) return [];
    runId = String(latest.id);
  }
  const where = ["run_id = ?"];
  const params: any[] = [runId];
  if (filter.dataset) { where.push("dataset = ?"); params.push(filter.dataset); }
  if (filter.scopeKey) { where.push("scope_key = ?"); params.push(filter.scopeKey); }
  if (filter.status) { where.push("status = ?"); params.push(filter.status); }
  const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
  const offset = Math.max(0, filter.offset ?? 0);
  const rows = db.prepare(
    `SELECT * FROM yahoo_coverage WHERE ${where.join(" AND ")}
     ORDER BY scope_key, dataset, variant LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);
  return rows.map((r: any) => ({
    runId: String(r.run_id),
    scopeKey: String(r.scope_key),
    dataset: String(r.dataset),
    variant: String(r.variant),
    status: String(r.status) as TaskStatus,
    requestCount: Number(r.request_count),
    captureCount: Number(r.capture_count),
    bytes: Number(r.bytes),
    leafCount: Number(r.leaf_count),
    earliest: r.earliest == null ? null : String(r.earliest),
    latest: r.latest == null ? null : String(r.latest),
    issues: JSON.parse(String(r.issues_json)),
    lastSuccessAt: r.last_success_at == null ? null : String(r.last_success_at),
  }));
}

export interface LeafQuery {
  runId?: string;
  dataset?: string;
  scopeKey?: string;
  variant?: string;
  pathPrefix?: string;
  pathContains?: string;
  valueContains?: string;
  valueType?: string;
  scanBytes?: number;
  captureId?: string;
  cursor?: string;
  limit?: number;
}

export interface LeafRow {
  runId: string;
  captureId: string;
  dataset: string;
  scopeKey: string;
  variant: string;
  pointer: string;
  type: string;
  text: string | null;
}

type LeafPosition = {
  runId: string;
  through: number;
  captureId: string;
  // null points at the start of a capture, "" is a real root pointer.
  pointer: string | null;
  byteOffset?: number;
};
const LEAF_CURSOR_VERSION = 2;

function encodeLeafCursor({ runId, through, captureId, pointer, byteOffset }: LeafPosition, binding: string): string {
  const position = { version: LEAF_CURSOR_VERSION, runId, through, captureId, pointer, byteOffset };
  const checksum = createHash("sha256").update(JSON.stringify(position)).update(binding).digest("base64url");
  return Buffer.from(JSON.stringify({ ...position, checksum })).toString("base64url");
}

function decodeLeafCursor(cursor: string): LeafPosition {
  let data;
  try {
    data = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new Error("invalid yahoo leaf cursor");
  }
  if (data?.version !== LEAF_CURSOR_VERSION || typeof data.runId !== "string" ||
      !Number.isSafeInteger(data.through) || data.through < 0 || typeof data.captureId !== "string" ||
      (data.byteOffset !== undefined && (!Number.isSafeInteger(data.byteOffset) || data.byteOffset <= 0)) ||
      (data.pointer !== null && typeof data.pointer !== "string")) {
    throw new Error("invalid yahoo leaf cursor");
  }
  return data;
}

// Reuse at most one decoded page source. scanBody still validates the gzip
// file and digest on every read so a missing or altered object fails closed.
let lastPage: {digest:string; contentType:string; leaves:Leaf[]} | undefined;

export async function queryYahooLeaves(input: LeafQuery) {
  return scanHistory(await sqliteDatabase(), input, Date.now() + 1000, true);
}

export async function scanHistory(
  db: Awaited<ReturnType<typeof sqliteDatabase>>, input: LeafQuery, deadline: number, allowSmallObject: boolean,
): Promise<{ rows: LeafRow[]; nextCursor: string | null; scannedBytes: number }> {
  const cursor = input.cursor == null ? null : decodeLeafCursor(input.cursor);
  const requested = input.runId ?? cursor?.runId;
  // Pre-0021 object archives have a library ID but no work_snapshot.
  const run = requested != null
    ? db.prepare("SELECT * FROM yahoo_runs WHERE id = ?").get(requested)
    : db.prepare("SELECT * FROM yahoo_runs ORDER BY started_at DESC, id DESC LIMIT 1").get();
  if (cursor && run?.id !== cursor.runId) throw new Error("invalid yahoo leaf cursor for another capture or run");
  if (!run) return { rows: [], nextCursor: null, scannedBytes: 0 };
  const runId = String(run.id);
  const libraryRow = db.prepare("SELECT library_id FROM yahoo_library WHERE id = 1").get() as any;
  const libraryId = libraryRow?.library_id == null ? "" : String(libraryRow.library_id);
  if (!libraryId) throw new Error("missing Yahoo history cursor library identity");
  const binding = JSON.stringify([
    libraryId,
    run.catalog_version,
    run.work_snapshot,
    input.dataset ?? null,
    input.scopeKey ?? null,
    input.variant ?? null,
    input.captureId ?? null,
    input.pathPrefix ?? null,
    input.pathContains ?? null,
    input.valueContains ?? null,
    input.valueType ?? null,
  ]);
  if (cursor && encodeLeafCursor(cursor, binding) !== input.cursor) throw new Error("invalid yahoo leaf cursor for another library, capture or query");
  const through = cursor?.through ?? Number(db.prepare(
    "SELECT COALESCE(MAX(commit_index),0) AS n FROM yahoo_capture_refs WHERE run_id=?"
  ).get(runId).n);
  const where = ["c.run_id = ?", "(r.commit_index <= ? OR r.capture_id IS NULL)"];
  const params: any[] = [runId, through];
  if (cursor) { where.push("c.id >= ?"); params.push(cursor.captureId); }
  if (input.dataset) { where.push("c.dataset = ?"); params.push(input.dataset); }
  if (input.scopeKey) { where.push("c.scope_key = ?"); params.push(input.scopeKey); }
  if (input.variant) { where.push("c.variant = ?"); params.push(input.variant); }
  if (input.captureId) { where.push("c.id = ?"); params.push(input.captureId); }
  const captures = db.prepare(
    `SELECT c.id, c.dataset, c.scope_key, c.variant, c.content_type, r.object_digest, r.leaf_count
     FROM yahoo_captures c
     LEFT JOIN yahoo_capture_refs r ON r.run_id = c.run_id AND r.capture_id = c.id
     WHERE ${where.join(" AND ")}
     ORDER BY c.id ASC LIMIT 1025`
  ).all(...params);
  if (cursor && captures[0]?.id !== cursor.captureId) throw new Error("missing capture for Yahoo history cursor");
  const limit = Math.max(1, Math.min(500, input.limit ?? 100));
  const budget = Math.max(1, input.scanBytes ?? 4 * 1024 * 1024);
  if (!Number.isSafeInteger(budget)) throw new Error("invalid Yahoo scan budget");
  const rows: LeafRow[] = [];
  let scannedBytes = 0;
  for (const [index,c] of captures.entries()) {
    const captureId = String(c.id);
    const position: LeafPosition = cursor?.captureId === captureId ? cursor : { runId, through, captureId, pointer: null };
    if (index >= 1024 || scannedBytes >= budget || Date.now() >= deadline) {
      return { rows, scannedBytes, nextCursor: encodeLeafCursor(position, binding) };
    }
    const offset = position.byteOffset ?? 0;
    const slice = await scanBody(db, runId, captureId, offset, budget - scannedBytes, deadline, allowSmallObject);
    scannedBytes += slice.scannedBytes;
    if (!slice.body) {
      const nextCursor = encodeLeafCursor({ ...position, byteOffset: offset + slice.scannedBytes }, binding);
      return { rows, scannedBytes, nextCursor };
    }
    const body = slice.body;
    if (!body.length && !c.leaf_count) continue;
    const digest = String(c.object_digest);
    const contentType = String(c.content_type ?? "");
    let leaves: Leaf[];
    if (lastPage?.digest === digest && lastPage.contentType === contentType) {
      leaves = lastPage.leaves;
    } else {
      leaves = flattenResponseText(body.toString("utf8"), contentType).leaves;
      leaves.sort((a, b) => Buffer.compare(Buffer.from(a.pointer), Buffer.from(b.pointer)));
      lastPage = body.length <= 8 * 1024 * 1024 ? {digest,contentType,leaves} : undefined;
    }
    let start = 0;
    if (cursor?.captureId === captureId && cursor.pointer !== null) {
      const after = Buffer.from(cursor.pointer);
      let high = leaves.length;
      while (start < high) {
        const middle = (start + high) >>> 1;
        if (Buffer.compare(Buffer.from(leaves[middle].pointer), after) <= 0) start = middle + 1;
        else high = middle;
      }
    }
    for (let i=start; i<leaves.length; i++) {
      if (i > start && (i - start) % 256 === 0 && Date.now() >= deadline) {
        const nextCursor = encodeLeafCursor({ runId, through, captureId, pointer: leaves[i - 1].pointer }, binding);
        return { rows, scannedBytes, nextCursor };
      }
      const leaf = leaves[i];
      if (input.valueType && leaf.type !== input.valueType) continue;
      if (input.pathPrefix != null && !leaf.pointer.startsWith(input.pathPrefix)) continue;
      if (input.pathContains != null && !leaf.pointer.includes(input.pathContains)) continue;
      if (input.valueContains != null && !(leaf.text ?? "").includes(input.valueContains)) continue;
      if (rows.length >= limit) {
        const last = rows.at(-1)!;
        return { rows, scannedBytes, nextCursor: encodeLeafCursor({...last,through}, binding) };
      }
      rows.push({
        runId,
        captureId,
        dataset: String(c.dataset),
        scopeKey: String(c.scope_key),
        variant: String(c.variant),
        pointer: leaf.pointer,
        type: leaf.type,
        text: leaf.text,
      });
    }
  }
  return { rows, scannedBytes, nextCursor: null };
}

export async function readYahooPayload(input: {
  runId?: string;
  captureId: string;
  offset?: number;
  maxBytes?: number;
  pointer?: string;
}): Promise<{
  runId: string;
  captureId: string;
  digest: string;
  contentType: string;
  totalBytes: number;
  offset: number;
  nextOffset: number | null;
  encoding: "base64";
  chunkBase64: string | null;
  redactedPaths: string[];
  pointer?: string;
  valueType?: string;
  valueText?: string | null;
} | null> {
  const db = await sqliteDatabase();
  let runId = input.runId;
  if (!runId) {
    const latest = db.prepare("SELECT id FROM yahoo_runs ORDER BY started_at DESC, id DESC LIMIT 1").get();
    if (!latest) return null;
    runId = String(latest.id);
  }
  const row: any = db.prepare("SELECT * FROM yahoo_captures WHERE run_id = ? AND id = ?").get(runId, input.captureId);
  if (!row) return null;
  const redactedPaths = JSON.parse(String(row.redacted_paths_json));
  const bodyBuf = await readBody(db, runId, String(row.id));
  const bodyText = bodyBuf.toString("utf8");
  if (input.pointer !== undefined) {
    validateJsonPointer(input.pointer);
    let valueText: string | null = null;
    let valueType = "null";
    try {
      const root = parseJsonExact(bodyText);
      const value = readJsonPointer(root, input.pointer);
      if (value) {
        valueType = value.kind;
        valueText = value.kind === "null" ? null : serializeJsonExact(value);
      }
    } catch (err: any) {
      throw new Error(`capture is not JSON or pointer is invalid: ${err?.message ?? err}`);
    }
    return {
      runId,
      captureId: String(row.id),
      digest: String(row.digest),
      contentType: String(row.content_type ?? ""),
      totalBytes: bodyBuf.length,
      offset: 0,
      nextOffset: null,
      encoding: "base64",
      chunkBase64: null,
      redactedPaths,
      pointer: input.pointer,
      valueType,
      valueText,
    };
  }
  const buf = bodyBuf;
  const offset = Math.max(0, Math.min(buf.length, input.offset ?? 0));
  const maxBytes = Math.max(1, Math.min(256 * 1024, input.maxBytes ?? 64 * 1024));
  const end = Math.min(buf.length, offset + maxBytes);
  return {
    runId,
    captureId: String(row.id),
    digest: String(row.digest),
    contentType: String(row.content_type ?? ""),
    totalBytes: buf.length,
    offset,
    nextOffset: end < buf.length ? end : null,
    encoding: "base64",
    chunkBase64: buf.subarray(offset, end).toString("base64"),
    redactedPaths,
  };
}

export async function getYahooRunCounts(runId: string): Promise<{ tasks: Record<string, number>; captures: number; leaves: number }> {
  const db = await sqliteDatabase();
  const tasks: Record<string, number> = {};
  for (const row of db.prepare(
    "SELECT status, COUNT(*) c FROM yahoo_tasks WHERE run_id = ? GROUP BY status ORDER BY status"
  ).all(runId)) tasks[String(row.status)] = Number(row.c);
  const captures = Number(db.prepare("SELECT COUNT(*) c FROM yahoo_captures WHERE run_id = ?").get(runId).c);
  const leaves = Number(db.prepare("SELECT COALESCE(SUM(leaf_count),0) c FROM yahoo_capture_refs WHERE run_id = ?").get(runId).c);
  return { tasks, captures, leaves };
}

export async function markYahooTask(
  runId: string,
  task: YahooTask,
  status: TaskStatus,
  terminal: string,
  issue?: string | null
): Promise<void> {
  const db = await sqliteDatabase();
  withSqliteTransaction(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO yahoo_tasks
       (run_id, task_key, parent_key, dataset, scope_key, variant, method, host, path, query_json, body_text,
        status, attempts, terminal, issue, dynamic, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
    ).run(
      runId, task.taskKey, task.parentKey ?? null, task.dataset, task.scopeKey, task.variant,
      task.request.method, task.request.host, task.request.path,
      JSON.stringify(sanitizeYahooQuery(task.request.query)),
      sanitizeYahooBody(task.request.body),
      status, 0, terminal, issue ?? null, task.dynamic ? 1 : 0
    );
    db.prepare(
      `UPDATE yahoo_tasks SET status = ?, terminal = ?, issue = ?, updated_at = CURRENT_TIMESTAMP
       WHERE run_id = ? AND task_key = ?`
    ).run(status, terminal, issue ?? null, runId, task.taskKey);
    refreshCoverage(db, runId, task.scopeKey, task.dataset, task.variant);
  });
}

export async function databaseHandleForYahoo(): Promise<any> {
  return sqliteDatabase();
}

export async function withYahooTransaction<T>(db: any, fn: () => T): Promise<T> {
  return withSqliteTransaction(db, fn);
}

export async function getRunManifest(runId: string): Promise<Manifest> {
  return (await getYahooRun(runId)).manifest;
}

export async function listPendingYahooTasks(runId: string, limit = 1000): Promise<YahooTask[]> {
  return listYahooTasks(runId, { statuses: ["pending"], limit });
}

export async function insertRunTasks(runId: string, tasks: YahooTask[]): Promise<number> {
  return addYahooTasks(runId, tasks);
}

export async function countYahooLeaves(runId: string): Promise<number> {
  const db = await sqliteDatabase();
  return Number(db.prepare("SELECT COALESCE(SUM(leaf_count),0) c FROM yahoo_capture_refs WHERE run_id = ?").get(runId).c);
}

export function selectTaskRequestSpec(task: YahooTask): YahooRequestSpec {
  return task.request;
}

// A rejected session may have no capture, including after an earlier network
// failure. A real response supersedes that evidence even at the same timestamp.
const retryableFailure = `status='failed' AND COALESCE((
    SELECT c.http_status=0 FROM yahoo_captures c
    JOIN yahoo_capture_refs r ON r.run_id=c.run_id AND r.capture_id=c.id
    WHERE c.run_id=yahoo_tasks.run_id AND c.task_key=yahoo_tasks.task_key
    ORDER BY r.commit_index DESC LIMIT 1
  ), terminal='transport-rejected')`;

export function hasRetryableYahooFailure(db: Awaited<ReturnType<typeof sqliteDatabase>>, runId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM yahoo_tasks WHERE run_id=? AND ${retryableFailure} LIMIT 1`).get(runId);
}

// The exclusive owner recovers the run, tasks and their coverage together.
// A second crash before the next capture must leave a runnable queue.
export async function recoverYahooQueue(runId: string): Promise<boolean> {
  const db = await sqliteDatabase();
  return withSqliteTransaction(db, () => {
    const changed = db.prepare(`UPDATE yahoo_tasks SET status='pending', issue=NULL, terminal=NULL
      WHERE run_id=? AND (status='running' OR (${retryableFailure}))
      RETURNING scope_key,dataset,variant`).all(runId);
    if (!db.prepare("SELECT 1 FROM yahoo_tasks WHERE run_id=? AND status='pending' LIMIT 1").get(runId))
      return false;
    db.prepare(`UPDATE yahoo_runs SET status='running', finished_at=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status IN ('partial','failed','success')`).run(runId);
    for (const row of changed) refreshCoverage(db, runId, row.scope_key, row.dataset, row.variant);
    return true;
  });
}

export async function yahooDigestAlreadySeen(
  runId: string,
  dataset: string,
  scopeKey: string,
  digest: string,
  family?: string
): Promise<boolean> {
  const db = await sqliteDatabase();
  return Boolean(db.prepare(
    "SELECT 1 FROM yahoo_captures WHERE run_id=? AND dataset=? AND scope_key=? AND digest=? AND (? IS NULL OR instr(variant,?)=1) LIMIT 1"
  ).get(runId, dataset, scopeKey, digest, family ?? null, family ?? null));
}

export async function countPendingYahooTasks(runId: string): Promise<number> {
  const db = await sqliteDatabase();
  return Number(db.prepare("SELECT COUNT(*) c FROM yahoo_tasks WHERE run_id = ? AND status = 'pending'").get(runId).c);
}

export async function listYahooDatasets(runId: string): Promise<string[]> {
  const db = await sqliteDatabase();
  return db.prepare("SELECT DISTINCT dataset FROM yahoo_captures WHERE run_id = ? ORDER BY dataset")
    .all(runId).map((r: any) => String(r.dataset));
}

export async function updateYahooRunLimits(
  runId: string,
  limits: { maxRequests?: number | null; maxBytes?: number | null }
): Promise<void> {
  const db = await sqliteDatabase();
  const run = await getYahooRun(runId);
  db.prepare(
    "UPDATE yahoo_runs SET max_requests = ?, max_bytes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
  ).run(
    limits.maxRequests === undefined ? run.maxRequests : limits.maxRequests,
    limits.maxBytes === undefined ? run.maxBytes : limits.maxBytes,
    runId
  );
}
