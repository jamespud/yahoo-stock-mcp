import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  planYahooFull,
  prepareRun,
  resumeYahooFull,
  runYahooFull,
  validateManifest,
  withYahooDeadline,
  type StockPlan,
  type RunYahooOptions,
} from "./yahoo-full.service.js";
import { planRefresh, scopeRefresh } from "./yahoo-refresh-clock.js";
import { taskLayer } from "../providers/yahoo-catalog.js";
import { YahooCaptureTransport } from "../providers/yahoo-transport.js";
import { normalizeScopeManifest, planScopes } from "./yahoo-scopes.js";
import {
  createGroup,
  readGroupEntries,
  readGroupResults,
  settle,
  updateGroupResult,
  type Outcome,
} from "../storage/yahoo-scopes.js";
import { checkWarehouse } from "../quant/warehouse.js";
import { getYahooRun, hasRetryableYahooFailure, insertYahooRun } from "../storage/yahoo-full.js";
import { finishStock } from "./yahoo-stock-refresh.js";
import { warehouseOutput } from "./yahoo-output-job.js";
import { sqliteDatabase } from "../storage/sqlite.js";
import { currentCatalog } from "../storage/yahoo-registry.js";
import { project } from "./yahoo-project.js";
import { type Manifest, type RunReport } from "../providers/yahoo-contracts.js";
import { probe } from "./yahoo-probe.js";
import { resumeRecheck } from "./yahoo-recheck.js";
import { groupRemaining, recordReceivedBytes, reserve, setBudgetLimit } from "../storage/yahoo-budget.js";
export { recheckDisputes } from "./yahoo-recheck.js";
export { probe, type ProbeResult } from "./yahoo-probe.js";

export interface CommandOptions extends RunYahooOptions {
  dryRun?: boolean;
  scheduledPreview?: boolean;
  stockPlans?: ReadonlyMap<string, StockPlan>;
}

export interface CommandResult {
  id: string;
  parts: Array<{
    id: string;
    status: string;
    required?: boolean;
    reasons?: string[];
    scopeKey?: string;
    completedPrefix?: number;
    requestsUsed?: number;
    receivedBytes?: number;
  }>;
  exitCode: 0 | 1 | 2;
  report?: RunReport;
  reports?: RunReport[];
  status?: Outcome | RunReport["status"];
  [key: string]: unknown;
}

function exitCodeFor(status: RunReport["status"], failedTasks = 0): 0 | 1 | 2 {
  if (status === "success") return 0;
  if (status === "partial") return failedTasks > 0 ? 1 : 2;
  if (status === "paused" || status === "limited") return 2;
  return 1;
}

function outcomeFor(report: RunReport): Outcome {
  if (report.status === "success") return "complete";
  if (report.status === "limited") return "limited";
  if (report.status === "paused") return "paused";
  if (report.status === "partial") return (report.tasks.failed ?? 0) > 0 ? "failed" : "limited";
  return "failed";
}

function reportReasons(report: RunReport): string[] {
  const reasons = [...report.issues];
  if (report.status === "paused")
    reasons.push(report.retryAt ? `retry at ${report.retryAt}` : "paused for budget or interruption");
  return reasons;
}

// A verified zero denominator can finish a directory traversal without
// producing a single business observation for the requested universe.
function scopeReport(report: RunReport): RunReport {
  const directory = report.screens?.filter(screen => /^universe:[^:]+$/.test(screen.scopeKey)).at(-1);
  if (report.status !== "success" || directory?.matched !== 0) return report;
  return { ...report, status: "limited", issues: [...report.issues, "empty universe: no verified members"] };
}

async function applyOutputs(
  manifest: Manifest,
  runs: Array<{ report: RunReport; scopeKey: string }>,
): Promise<{ parts: CommandResult["parts"]; exitCode: 0 | 1 | 2 }> {
  const parts: CommandResult["parts"] = [];
  let exitCode: 0 | 1 | 2 = 0;
  const outputs = manifest.outputs ?? ["archive"];
  if (outputs.includes("standard")) {
    const db = await sqliteDatabase();
    for (const { report, scopeKey } of runs) {
      if (report.status === "paused") {
        parts.push({ id: `project:${report.runId}`, status: "paused", required: true, reasons: ["archive paused"] });
        if (!exitCode) exitCode = 2;
        continue;
      }
      const calendar = db.prepare("SELECT calendar_json FROM yahoo_runs WHERE id=?").get(report.runId);
      const refresh = JSON.parse(calendar?.calendar_json ?? "{}").refresh;
      if (refresh && (scopeKey.startsWith("market:") || !refresh.initial) && refresh.layers.includes(0) &&
          !db.prepare("SELECT 1 FROM yahoo_tasks WHERE run_id=? AND layer>0 AND dataset!='symbol-seed'").get(report.runId)) {
        parts.push({ id: `project:${report.runId}`, status: "complete", required: false, reasons: ["directory only, no new stock data due"] });
        continue;
      }
      const target = db.prepare("SELECT instrument_id FROM yahoo_stock_refresh WHERE run_id=?").get(report.runId);
      const projected = await project(db, report.runId, scopeKey, target?.instrument_id ?? undefined, true);
      parts.push({
        id: `project:${report.runId}`,
        status: projected.status,
        required: true,
        reasons: projected.reasons,
      });
      if (projected.status === "failed") exitCode = 1;
      else if ((projected.status === "paused" || projected.status === "limited") && exitCode === 0) exitCode = 2;
    }
  }
  return { parts, exitCode };
}

async function executeGroup(
  entries: Awaited<ReturnType<typeof readGroupEntries>>,
  groupId: string,
  options: CommandOptions,
  childId?: string,
): Promise<CommandResult> {
  const db = await sqliteDatabase();
  const byId = new Map<string, RunReport>();
  // Child runs rotate one task at a time. Retain the anonymous session for
  // this invocation only. Each child installs its own accounting hooks.
  const transport = options.transport ?? new YahooCaptureTransport({ now: options.now });
  const { signal } = options;
  if (!childId && (options.maxRequests !== undefined || options.maxBytes !== undefined)) {
    const scope = "group:" + groupId;
    const prior = db.prepare("SELECT max_requests,max_bytes FROM yahoo_budget_limits WHERE scope=?").get(scope);
    setBudgetLimit(db, scope, {
      maxRequests: options.maxRequests === undefined ? prior?.max_requests : options.maxRequests,
      maxBytes: options.maxBytes === undefined ? prior?.max_bytes : options.maxBytes,
    });
  }
  // Diagnostics have no business captures. Their prefix and HTTP ledger are
  // durable even when a slice stops before completing the next control.
  const probeProgress = (runId: string) => db.prepare(`
    SELECT s.key AS scopeKey, s.probe_prefix AS completedPrefix,
      COALESCE(SUM(a.requests),0) AS requestsUsed, COALESCE(SUM(a.received_bytes),0) AS receivedBytes
    FROM yahoo_scope_results s LEFT JOIN yahoo_budget_attempts a ON a.run_id=s.run_id
    WHERE s.run_id=? AND s.kind='probe' GROUP BY s.run_id
  `).get(runId);
  const queue = [...entries];
  const dispatched = new Set<string>();
  while (queue.length) {
    const entry = queue.shift()!;
    if (entry.kind === "probe") {
      if (entry.status === "complete") continue;
      const remaining = groupRemaining(db, entry.runId);
      const progress = probeProgress(entry.runId);
      if (childId) {
        // Only a parent resume may change the shared ceiling.
        if (options.maxRequests != null)
          remaining.maxRequests = Math.min(remaining.maxRequests ?? Infinity, Math.max(0, options.maxRequests - progress.requestsUsed));
        if (options.maxBytes != null)
          remaining.maxBytes = Math.min(remaining.maxBytes ?? Infinity, options.maxBytes);
      }
      if (signal?.aborted || remaining.maxRequests === 0 || remaining.maxBytes === 0) {
        await updateGroupResult(groupId, entry.runId, {
          status: "paused",
          required: true,
          reasons: ["probe budget exhausted"],
        });
        continue;
      }
      const market = entry.key.replace(/^probe:/, "");
      const now = options.now ?? Date.now;
      let attemptId: string;
      let retryAt = 0;
      const result = await probe(market, {
        ...options,
        transport,
        ...remaining,
        startIndex: progress.completedPrefix,
        onAttempt: (host) => {
          const at = now();
          const until = Number(
            db.prepare("SELECT retry_at_ms FROM yahoo_host_retry_at WHERE host=?").get(host)?.retry_at_ms ?? 0,
          );
          if (until > at) {
            retryAt = until;
            throw Object.assign(new Error("YAHOO_HOST_COOLDOWN"), { retryAfterMs: until - at });
          }
          attemptId = reserve(
            db,
            { runId: entry.runId, key: entry.key, market, generation: 1, owner: groupId, expiresAt: at + 60_000 },
            host,
            at,
          );
        },
        onResponseBytes: bytes => recordReceivedBytes(db, attemptId, bytes),
        onThrottle: (host, until) => {
          retryAt = until;
          db.prepare(
            `INSERT INTO yahoo_host_retry_at(host,retry_at_ms) VALUES (?,?)
            ON CONFLICT(host) DO UPDATE SET retry_at_ms=MAX(retry_at_ms,excluded.retry_at_ms)`,
          ).run(host, until);
        },
      });
      db.prepare("UPDATE yahoo_scope_results SET probe_prefix=MAX(probe_prefix,?) WHERE run_id=?").run(
        result.completedPrefix,
        entry.runId,
      );
      const paused =
        retryAt ||
        signal?.aborted ||
        result.diagnostics.some((reason) => /budget reached|budget exceeded/.test(reason));
      const outcome: Outcome =
        result.status === "failed"
          ? "failed"
          : paused
            ? "paused"
            : result.status === "unverified"
              ? "limited"
              : result.status;
      const reasons = [...result.diagnostics];
      if (retryAt) reasons.push("retry at " + new Date(retryAt).toISOString());
      await updateGroupResult(groupId, entry.runId, { status: outcome, required: true, reasons });
      continue;
    }
    // Yield between runs so that even a market with thousands of ready
    // pages cannot monopolize the group. The final run may drain normally.
    const result = await runYahooFull({ runId: entry.runId }, { ...options, transport }, {
      rotate: queue.length > 0, continuing: dispatched.has(entry.runId),
    });
    dispatched.add(entry.runId);
    if (!result) {
      queue.push(entry);
      continue;
    }
    const report = scopeReport(result);
    byId.set(entry.runId, report);
    await updateGroupResult(groupId, entry.runId, {
      status: outcomeFor(report),
      required: entry.required,
      reasons: reportReasons(report),
    });
  }
  const results = (await readGroupResults(groupId)).filter(part => !childId || part.id === childId);
  const total = settle(results);
  const nonProbeEntries = entries.filter((entry) => entry.kind !== "probe");
  const reports = nonProbeEntries.map((entry) => byId.get(entry.runId)!);
  // A mixed CLI batch can have archive-only and standard children. Apply
  // each child's frozen outputs separately, including on a group resume.
  const output: CommandResult = {id: groupId, parts: [], exitCode: 0};
  for (const [index, entry] of nonProbeEntries.entries()) {
    const report = reports[index];
    const symbol = entry.manifest.symbols?.[0];
    const projection = await applyOutputs(entry.manifest, [{ report, scopeKey: symbol ? `symbol:${symbol}` : entry.key }]);
    const child = await finishStock({
      id: report.runId, report, parts: projection.parts,
      exitCode: projection.exitCode || exitCodeFor(report.status, report.tasks.failed ?? 0),
    }, signal);
    for (const part of child.parts) {
      output.parts.push(part.id === "investing" ? {...part, id: "investing:" + report.runId} : part);
    }
    if (child.exitCode === 1 || !output.exitCode) output.exitCode = child.exitCode;
  }
  const exitCode = (output.exitCode === 1 || total.exitCode === 1 ? 1 : Math.max(output.exitCode, total.exitCode)) as
    | 0
    | 1
    | 2;
  const id = childId ?? groupId;
  const probes = new Set(entries.filter(entry => entry.kind === "probe").map(entry => entry.runId));
  return {
    id,
    ...(results.some(part => part.status === "paused") ? { resumeId: id } : {}),
    status: exitCode === 1 ? "failed" : output.exitCode === 2 && total.status === "complete" ? "limited" : total.status,
    parts: [
      ...results.map(part => probes.has(part.id) ? { ...part, ...probeProgress(part.id) } : part),
      ...output.parts,
    ],
    exitCode,
    reports,
  };
}

export async function execute(
  input: Manifest | { resume: string },
  options: CommandOptions = {},
): Promise<CommandResult> {
  options = withYahooDeadline(options);
  let analytics = false;
  let preflightId: string | undefined;
  if ("resume" in input && !options.dryRun) {
    const db = await sqliteDatabase();
    if (db.prepare("SELECT 1 FROM yahoo_runs WHERE id=? AND json_type(calendar_json, '$.recheck')='object'").get(input.resume))
      return resumeRecheck(db, input.resume, options);
    const saved = db.prepare("SELECT * FROM yahoo_preflights WHERE id=?").get(input.resume);
    if (saved?.request_id) input = { resume: saved.request_id };
    else if (saved) {
      preflightId = input.resume;
      input = JSON.parse(saved.manifest_json);
    }
  }
  if ("resume" in input) {
    if (options.dryRun) throw new Error("dryRun cannot resume a run");
    const existing = await warehouseOutput(input.resume, options.signal);
    if (existing) return existing;
    const entries = await readGroupEntries(input.resume);
    const probe = !entries.length && (await sqliteDatabase()).prepare("SELECT 1 FROM yahoo_scope_results WHERE run_id=? AND kind='probe'").get(input.resume);
    analytics = !probe && (entries.length
      ? entries.some(entry => entry.manifest.outputs?.includes("analytics"))
      : !!(await getYahooRun(input.resume)).manifest.outputs?.includes("analytics"));
  } else {
    analytics = !!validateManifest(input).outputs?.includes("analytics");
  }
  if (analytics && !(await checkWarehouse(options.signal))) {
    if (options.signal?.aborted && !options.dryRun) {
      const id = "resume" in input ? input.resume : preflightId ?? randomUUID();
      if (!("resume" in input) && !preflightId) {
        const db = await sqliteDatabase();
        const frozen = { ...input, maxRequests: options.maxRequests ?? input.maxRequests, maxBytes: options.maxBytes ?? input.maxBytes };
        db.prepare("INSERT INTO yahoo_preflights(id,manifest_json) VALUES(?,?)").run(id, JSON.stringify(frozen));
      }
      return { id, resumeId: id, status: "paused", exitCode: 2,
        parts: [{id: "preflight", status: "paused", required: true, reasons: ["warehouse preflight interrupted"]}] };
    }
    return {
      id: "resume" in input ? input.resume : preflightId ?? "",
      status: "failed",
      parts: [],
      exitCode: 1,
      reasons: ["analytics output requires the optional warehouse runtime before any network request"],
    };
  }
  if (preflightId) {
    const planned = options.onPlanned;
    const db = await sqliteDatabase();
    options = { ...options, onPlanned(id) {
      if (!db.prepare("UPDATE yahoo_preflights SET request_id=? WHERE id=? AND request_id IS NULL").run(id, preflightId).changes)
        throw new Error("analytics preflight already resumed");
      planned?.(id);
    }};
  }
  const result = await executeArchive(input, options);
  if (options.dryRun) return result;
  if (!analytics) return finishStock(result, options.signal);
  return (await warehouseOutput(result.id, options.signal, result)) ?? result;
}

async function executeArchive(input: Manifest | { resume: string }, options: CommandOptions): Promise<CommandResult> {
  if ("resume" in input) {
    const entries = await readGroupEntries(input.resume);
    if (entries.length) return executeGroup(entries, input.resume, options);
    const db = await sqliteDatabase();
    const parent = db.prepare("SELECT group_id,kind FROM yahoo_scope_results WHERE run_id=?").get(input.resume);
    if (parent?.kind === "probe") {
      const groupId = String(parent.group_id);
      const child = (await readGroupEntries(groupId)).filter((entry) => entry.runId === input.resume);
      return executeGroup(child, groupId, options, input.resume);
    }
    const report = scopeReport(await resumeYahooFull(input.resume, options));
    if (parent)
      await updateGroupResult(String(parent.group_id), report.runId, {
        status: outcomeFor(report),
        required: true,
        reasons: reportReasons(report),
      });
    const stored = await getYahooRun(report.runId);
    const scopeKey = stored.manifest.symbols?.[0]
      ? `symbol:${stored.manifest.symbols[0]}`
      : stored.manifest.regions?.[0]
        ? `market:${stored.manifest.regions[0].toUpperCase()}`
        : report.runId;
    const output = await applyOutputs(stored.manifest, [{ report, scopeKey }]);
    const baseExit = exitCodeFor(report.status, report.tasks.failed ?? 0);
    const exitCode = (output.exitCode === 1 || baseExit === 1 ? 1 : Math.max(output.exitCode, baseExit)) as 0 | 1 | 2;
    return {
      ...report,
      status:
        exitCode === 1 ? "failed" : output.exitCode === 2 && report.status === "success" ? "limited" : report.status,
      id: report.runId,
      parts: [{ id: report.runId, status: report.status }, ...output.parts],
      exitCode,
      report,
    };
  }
  const validated = normalizeScopeManifest(input);
  if (options.maxRequests != null) validated.maxRequests = options.maxRequests;
  if (options.maxBytes != null) validated.maxBytes = options.maxBytes;
  const now = options.now ?? Date.now;
  const refresh = options.refresh;
  const planFor = (symbol: string) => options.stockPlans?.get(symbol) ?? options.stockChart;
  const scopes = planScopes(validated, now(), !!refresh || options.scheduledPreview, planFor).filter(scope => {
    if (!refresh || refresh.initial) return true;
    if (scope.kind === "universe") return !!scopeRefresh(refresh,scope.manifest)?.layers.length;
    return scope.tasks.some(t => refresh.layers.includes(taskLayer(t)));
  });
  if (!scopes.length) throw new Error("manifest produced no Yahoo scopes");
  const stockFor = (scope: typeof scopes[number]) =>
    scope.kind === "symbol" ? planFor(scope.manifest.symbols![0]) : undefined;
  if (options.dryRun) {
    const plan = planYahooFull(scopes.length === 1 && stockFor(scopes[0]) ? scopes[0].manifest : validated, now(), scopes.flatMap(scope => scope.tasks));
    return {
      ...plan,
      id: plan.catalogVersion,
      parts: [],
      exitCode: 0,
      scopes: scopes.map((scope) => ({
        kind: scope.kind,
        key: scope.key,
        requests: scope.tasks.length,
        datasets: [...new Set(scope.tasks.map((task) => task.dataset))],
      })),
      analyticsAvailable: validated.outputs?.includes("analytics") ? true : undefined,
    };
  }
  if (scopes.length === 1 && scopes[0].kind !== "probe") {
    const report = scopeReport(await runYahooFull(scopes[0].manifest, {...options, stockChart: stockFor(scopes[0])}));
    const output = await applyOutputs(scopes[0].manifest, [{ report, scopeKey: scopes[0].key }]);
    const baseExit = exitCodeFor(report.status, report.tasks.failed ?? 0);
    const exitCode = (output.exitCode === 1 || baseExit === 1 ? 1 : Math.max(output.exitCode, baseExit)) as 0 | 1 | 2;
    return {
      ...report,
      status:
        exitCode === 1 ? "failed" : output.exitCode === 2 && report.status === "success" ? "limited" : report.status,
      id: report.runId,
      parts: [
        { id: report.runId, status: outcomeFor(report), required: true, reasons: reportReasons(report) },
        ...output.parts,
      ],
      exitCode,
      report,
    };
  }
  const start = now();
  // Group planning runs in one transaction, before any child can discover fields.
  const catalogs = new Map<Manifest["strategy"], ReturnType<typeof currentCatalog>>();
  const group = await createGroup(
    scopes,
    start,
    undefined,
    undefined,
    (db, scope, groupId, runId) => {
      const { strategy } = scope.manifest;
      if (!catalogs.has(strategy)) catalogs.set(strategy, currentCatalog(db, strategy));
      const plan = prepareRun(db, scope.manifest, start, groupId, options.refresh, stockFor(scope), catalogs.get(strategy));
      insertYahooRun(db, runId, plan);
    },
    options.onPlanned,
  );
  const entries = await readGroupEntries(group.id);
  for (const entry of entries) {
    if (entry.kind !== "probe") await options.onCreated?.(entry.runId, entry.manifest);
  }
  return executeGroup(entries, group.id, options);
}

// Schedules are opt-in. Their identity excludes the ceilings so raising a
// limit continues the original run instead of silently resetting its budget.
export async function schedule(input: Manifest, options: CommandOptions, cycles = 1): Promise<CommandResult> {
  const manifest = normalizeScopeManifest(input);
  if (!manifest.regions?.length && !manifest.universe?.length)
    throw new Error("schedule requires an explicit market or universe");
  if (options.maxRequests == null && options.maxBytes == null) throw new Error("schedule requires a budget");
  const db = await sqliteDatabase();
  const now = options.now ?? Date.now;
  const key = createHash("sha256")
    .update(JSON.stringify({ ...manifest, maxRequests: undefined, maxBytes: undefined }))
    .digest("hex");
  const current = db.prepare("SELECT resume_id,next_at,triggers_json FROM yahoo_schedules WHERE schedule_key=?");
  const save = db.prepare(`UPDATE yahoo_schedules SET resume_id=?,next_at=?,cycles=cycles+1 WHERE schedule_key=? AND resume_id=?`);
  const claim = db.prepare(`INSERT INTO yahoo_schedules(schedule_key,resume_id,next_at,cycles,triggers_json)
    VALUES(?,?,0,0,?) ON CONFLICT(schedule_key) DO UPDATE SET resume_id=excluded.resume_id,next_at=0,triggers_json=excluded.triggers_json
    WHERE resume_id IS NULL AND triggers_json IS ?`);
  class AlreadyScheduled extends Error {}
  let result: CommandResult | undefined;
  for (let cycle = 0; cycle < cycles; cycle++) {
    const prior = current.get(key);
    const id = prior?.resume_id as string | undefined;
    const previous = JSON.parse(prior?.triggers_json ?? "null");
    const decision = planRefresh(db,manifest,now(),previous);
    if (!id && !decision.layers.length) {
      if (!cycle) return { id: key, status: "paused", exitCode: 2, retryAt: new Date(decision.next).toISOString(), parts: [] };
      // New disclosure evidence can arrive before the next timed trigger.
      await wait(Math.min(60_000, Math.max(0,decision.next-now())),undefined,{signal:options.signal});
      cycle--;
      continue;
    }
    const refresh = { initial: !previous, layers: decision.layers, versions: decision.versions, closedMarkets: decision.closedMarkets, windowMarkets: decision.windowMarkets,
      markets: [...(manifest.regions ?? []), ...(manifest.universe ?? [])] };
    try {
      result = await execute(id ? { resume: id } : manifest, {
        ...options, refresh, drainDepth: true,
        onPlanned(value) {
          if (!claim.run(key, value, JSON.stringify(decision.state), prior?.triggers_json ?? null).changes)
            throw new AlreadyScheduled();
        },
      });
    } catch (error) {
      if (!(error instanceof AlreadyScheduled) &&
          !(error instanceof Error && error.message.startsWith("yahoo run already in progress:"))) throw error;
      return { id: String(current.get(key)?.resume_id ?? key), status: "paused", exitCode: 2, parts: [] };
    }
    const reports = result.reports ?? (result.report ? [result.report] : []);
    const paused = result.status === "paused" || reports.some(r => r.status === "paused");
    const finished = now();
    const retry = reports.map(r => Date.parse(r.retryAt ?? "")).filter(t => t > finished);
    const next = planRefresh(db, manifest, finished, id ? previous : decision.state);
    // Each failed run owns its backoff. Keep the trigger and group budget
    // while allowing unaffected siblings to continue.
    // A terminal task failure takes precedence over a budget pause in the
    // report. Pending siblings still own the original schedule and ledger.
    const resume = paused || reports.some(r =>
      (r.tasks.pending ?? 0) > 0 || (r.tasks.failed && hasRetryableYahooFailure(db, r.runId)));
    const due = resume ? (retry.length ? Math.min(...retry) : 0) : next.layers.length ? finished : next.next;
    if (resume) {
      result.resumeId = result.id;
      if (due) result.retryAt = new Date(due).toISOString();
    }
    save.run(resume ? result.id : null, due, key, id ?? result.id);
    if (result.exitCode === 1 || (paused && !due) || (!paused && manifest.streamSeconds)) break;
    if (paused && cycle + 1 < cycles) await wait(Math.max(0, due - now()), undefined, { signal: options.signal });
  }
  if (!result) throw new Error("schedule requires at least one cycle");
  return result;
}
