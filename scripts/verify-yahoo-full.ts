#!/usr/bin/env node
import { CATALOG_VERSION } from "../src/providers/yahoo-catalog.js";
import { seriesAudit } from "./yahoo-verifier-series.js";
import { registrySummary } from "../src/storage/yahoo-registry.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { checkBody, connectArchive, snapshot } from "./yahoo-verifier-archive.js";
import { businessAudit } from "./yahoo-verifier-business.js";
import { readBody } from "../src/storage/yahoo-objects.js";
import { flattenResponseText } from "../src/providers/yahoo-transport.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsxBin = resolve(root, "node_modules/.bin/tsx" + (process.platform === "win32" ? ".cmd" : ""));
const args = process.argv.slice(2);
const flagValue = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const has = (name: string) => args.includes(name);

if (has("--replay") && !flagValue("--db")) {
  const child = spawnSync(process.execPath, [tsxBin, resolve(root, "scripts/test-yahoo-verifier.ts")], {
    cwd: root, stdio: "inherit", env: process.env,
  });
  process.exit(child.status ?? 1);
}

let dbPath = flagValue("--db");
let runId = flagValue("--runId");
let liveReport: any = null;

if (has("--live")) {
  const tempDir = mkdtempSync(resolve(tmpdir(), "yahoo-verify-live-"));
  dbPath = resolve(tempDir, "live.db");
  const setup = openDatabase(dbPath);
  applySqliteMigrations(setup);
  setup.close();
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
  const service = await import("../src/services/yahoo-full.service.js");
  const symbols = (flagValue("--symbols") ?? "AAPL").split(",").map((s) => s.trim()).filter(Boolean);
  const maxRequests = flagValue("--max-requests") ? Number(flagValue("--max-requests")) : 1500;
  liveReport = await service.runYahooFull({
    symbols,
    regions: flagValue("--regions")?.split(",").map((s) => s.trim()).filter(Boolean),
    includeDiscovery: !has("--no-discover"),
    maxRequests,
  });
  runId = liveReport.runId;
  console.error(`live database: ${dbPath}`);
}

if (!dbPath) {
  console.error("verify-yahoo-full: provide --live, --replay, or --db <path> [--runId id]");
  process.exit(1);
}

function group(r: any) {
  return JSON.stringify([r.scope_key, r.dataset, r.variant]);
}
function label(r: any) {
  return [r.scope_key, r.dataset, r.variant].join("/");
}
function aggregate(statuses: string[]) {
  if (statuses.includes("paused")) return "paused";
  if (statuses.some(s => ["pending", "running"].includes(s))) return "running";
  if (statuses.every(s => s === "complete")) return "complete";
  if (statuses.every(s => s === "restricted")) return "restricted";
  if (statuses.includes("failed") || (!statuses.includes("complete") && statuses.includes("restricted"))) return "failed";
  return "limited";
}

async function verify(copy: ReturnType<typeof snapshot>) {
  const db = copy.db;
  const run: any = runId ? db.prepare("SELECT * FROM yahoo_runs WHERE id=?").get(runId)
    : db.prepare("SELECT * FROM yahoo_runs ORDER BY started_at DESC,id DESC LIMIT 1").get();
  if (!run) throw new Error("no Yahoo run found");
  if (run.catalog_version !== CATALOG_VERSION)
    throw new Error(`Unsupported Yahoo catalog version ${run.catalog_version}, expected ${CATALOG_VERSION}`);
  const id = String(run.id);
  const tasks: any[] = db.prepare("SELECT * FROM yahoo_tasks WHERE run_id=?").all(id);
  const coverage: any[] = db.prepare("SELECT * FROM yahoo_coverage WHERE run_id=? ORDER BY scope_key,dataset,variant").all(id);
  const captures = db.prepare("SELECT id FROM yahoo_captures WHERE run_id=? ORDER BY rowid").all(id);
  const get = db.prepare("SELECT * FROM yahoo_captures WHERE run_id=? AND id=?");
  const laterResponse = db.prepare(`SELECT 1 FROM yahoo_captures c
    JOIN yahoo_capture_refs r ON r.run_id=c.run_id AND r.capture_id=c.id
    WHERE c.run_id=? AND c.task_key=? AND c.http_status>0
      AND r.commit_index>(SELECT commit_index FROM yahoo_capture_refs WHERE run_id=? AND capture_id=?) LIMIT 1`);
  const blockers: string[] = [];
  const limits: string[] = [];
  const manifest = JSON.parse(run.manifest_json);
  const normalized = seriesAudit(db, id, manifest, tasks, blockers);
  const audit = businessAudit(manifest, Date.parse(run.started_at), tasks, blockers, normalized.ambiguous);
  const byKey = new Map(tasks.map(t => [t.task_key, t]));
  const attempts = tasks.reduce((sum, task) => sum + task.attempts, 0);
  if (attempts !== run.requests_used || (run.max_requests != null && attempts > run.max_requests))
    blockers.push(`request accounting mismatch attempts=${attempts} used=${run.requests_used}`);
  const archived = Number(db.prepare("SELECT COALESCE(SUM(byte_length),0) n FROM yahoo_captures WHERE run_id=?").get(id)!.n);
  if (archived !== run.bytes_used || (run.max_bytes != null && archived > run.max_bytes))
    blockers.push(`byte accounting mismatch archived=${archived} used=${run.bytes_used}`);
  const observed = new Set<string>();
  const taskCounts: Record<string, number> = {};
  const groups = new Map<string, { tasks: any[]; bytes: number; count: number; actual: number; expected: number;
    earliest: string | null; latest: string | null; success: string | null }>();
  for (const t of tasks) {
    const k = group(t);
    if (!groups.has(k)) groups.set(k, { tasks: [], bytes: 0, count: 0, actual: 0, expected: 0, earliest: null, latest: null, success: null });
    groups.get(k)!.tasks.push(t);
    taskCounts[t.status] = (taskCounts[t.status] ?? 0) + 1;
    if (t.parent_key && !byKey.has(t.parent_key)) blockers.push(label(t) + " missing parent task");
    if (!["complete", "restricted", "limited", "unprobed"].includes(t.status)) blockers.push(label(t) + " " + t.status);
  }
  if (!taskCounts.complete || !captures.length || !["success", "partial"].includes(run.status)) blockers.push("incomplete run " + run.status);
  for (const status of ["limited", "restricted", "unprobed"]) if (taskCounts[status]) limits.push(status + " tasks " + taskCounts[status]);
  if (run.status === "partial" && !limits.length) limits.push("partial run");
  let dynamic2xx = 0;
  let actualLeaves = 0;
  let expectedLeaves = 0;
  const mcp = await connectArchive(copy.path, id);
  try {
    await mcp.coverage(coverage);
    for (const row of captures) {
      const c: any = get.get(id, row.id);
      const t = byKey.get(c.task_key);
      const fail = (msg: string) => blockers.push(label(c) + " " + c.id + " " + msg);
      let bodyText = "";
      try {
        bodyText = (await readBody(db, id, String(c.id))).toString("utf8");
      } catch (error: any) {
        fail("leaf mismatch: " + (error?.message ?? String(error)));
      }
      const verifiedCapture = { ...c, body_text: bodyText };
      const noResponse = c.http_status === 0 && !bodyText;
      const leaves = noResponse ? [] : flattenResponseText(bodyText, String(c.content_type ?? "")).leaves;
      const rows = [...leaves].sort((a, b) => Buffer.compare(Buffer.from(a.pointer), Buffer.from(b.pointer))).map((leaf) => ({
        run_id: id,
        capture_id: String(c.id),
        task_key: String(c.task_key),
        dataset: String(c.dataset),
        scope_key: String(c.scope_key),
        variant: String(c.variant),
        pointer: leaf.pointer,
        value_type: leaf.type,
        value_text: leaf.text,
      }));
      const expected = checkBody(verifiedCapture, rows, fail);
      actualLeaves += rows.length;
      expectedLeaves += expected;
      await mcp.capture(verifiedCapture, rows);
      if (!t || group(t) !== group(c)) { fail("missing or mismatched task"); continue; }
      observed.add(t.task_key);
      const g = groups.get(group(t))!;
      g.bytes += c.byte_length;
      g.count++;
      g.expected += expected;
      g.actual += rows.length;
      if (!g.earliest || g.earliest > c.fetched_at) g.earliest = c.fetched_at;
      if (!g.latest || g.latest < c.fetched_at) g.latest = c.fetched_at;
      if (c.http_status >= 200 && c.http_status < 300) {
        if (!g.success || g.success < c.fetched_at) g.success = c.fetched_at;
        if (c.dynamic && c.dataset === "dynamic" && t.status === "complete") dynamic2xx++;
      }
      const q = JSON.parse(c.query_json);
      if (q.crumb === "[REDACTED]") delete q.crumb;
      if (!c.dataset.startsWith("discovery-") && (t.method !== c.method || t.path !== c.path ||
          t.body_text !== c.request_body || t.query_json !== JSON.stringify(q))) fail("capture request mismatch");
      // The transport error counts toward the archive and MCP totals above.
      // Only the replacement response describes business coverage.
      if (noResponse && laterResponse.get(id, c.task_key, id, c.id)) continue;
      audit.observe(t, verifiedCapture, fail);
      normalized.observe(t, verifiedCapture, fail);
    }
    await normalized.finish(mcp);
  } catch (error) { blockers.push(String(error)); } finally { await mcp.close(); }
  const total = Number(db.prepare("SELECT COALESCE(SUM(leaf_count),0) n FROM yahoo_capture_refs WHERE run_id=?").get(id)!.n);
  if (actualLeaves !== total) blockers.push("orphan leaf rows");
  for (const t of tasks) {
    if (!observed.has(t.task_key) && t.dataset !== "symbol-seed" && t.status !== "unprobed")
      blockers.push(label(t) + " missing capture");
  }
  for (const r of coverage) {
    const g = groups.get(group(r));
    if (!g) { blockers.push(label(r) + " orphan coverage"); continue; }
    const attempts = g.tasks.reduce((n, t) => n + t.attempts, 0);
    if (g.count !== r.capture_count || g.bytes !== r.bytes || g.actual !== r.leaf_count || g.expected !== r.leaf_count ||
        attempts !== r.request_count || g.earliest !== r.earliest || g.latest !== r.latest || g.success !== r.last_success_at ||
        aggregate(g.tasks.map(t => t.status)) !== r.status) blockers.push(label(r) + " coverage mismatch");
    groups.delete(group(r));
  }
  for (const g of groups.values()) blockers.push(label(g.tasks[0]) + " missing coverage");
  const { symbols, screeners } = audit.finish();
  const completed = (dataset: string) => tasks.filter(t => t.dataset === dataset && t.status === "complete").length;
  const discovery = { pages: completed("discovery-page"), assets: completed("discovery-asset"), dynamic2xx };
  if (manifest.includeDiscovery !== false && manifest.symbols?.length) {
    if (!discovery.assets) limits.push("no public discovery asset completed");
    if (!dynamic2xx) limits.push("no dynamic endpoint response captured");
  }
  const datasets = db.prepare(`SELECT dataset,status,COUNT(*) tasks,SUM(leaf_count) leaves,SUM(bytes) bytes,
    SUM(request_count) requests FROM yahoo_coverage WHERE run_id=? GROUP BY dataset,status ORDER BY dataset,status`).all(id);
  const series=registrySummary(db,id);
  if(series.conflicts || series.templates.drift || series.templates.unparsed || series.capabilities.degraded)
    limits.push("series conflicts, template drift or degraded coverage");
  const exitCode = blockers.length ? 1 : limits.length ? 2 : 0;
  return { status: ["complete", "blocked", "limited"][exitCode], exitCode, runId: id, dbPath,
    catalogVersion: run.catalog_version, requestsUsed: run.requests_used, bytesUsed: run.bytes_used, taskCounts,
    sqlite: { captures: captures.length, attempts, archivedBytes: archived, expectedLeaves, actualLeaves }, mcp: mcp.stats,
    symbols, screeners, discovery, series, datasets, blockers, limits, liveReport };
}

const copy = snapshot(dbPath);
try {
  const report = await verify(copy).catch(error => ({
    status: "blocked", exitCode: 1, runId, dbPath, blockers: [String(error)], limits: [],
  }));
  const json = JSON.stringify(report, null, 2);
  const output = flagValue("--output");
  if (output) writeFileSync(output, json);
  console.log(json);
  process.exitCode = report.exitCode;
} finally {
  copy.close();
}
