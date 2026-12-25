import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  planYahooFull,
  prepareRun,
  resumeYahooFull,
  runYahooFull,
  validateManifest,
  type RunYahooOptions,
} from "./yahoo-full.service.js";
import { planScopes } from "./yahoo-scopes.js";
import {
  createGroup,
  readGroupEntries,
  readGroupResults,
  settle,
  updateGroupResult,
  type Outcome,
} from "../storage/yahoo-scopes.js";
import { checkWarehouse, buildWarehouse } from "../quant/warehouse.js";
import { getYahooRun, insertYahooRun } from "../storage/yahoo-full.js";
import { freezeInput } from "../storage/yahoo-input.js";
import { sqliteDatabase } from "../storage/sqlite.js";
import { project } from "./yahoo-project.js";
import { type Manifest, type RunReport } from "../providers/yahoo-contracts.js";
import { probe } from "./yahoo-probe.js";
import { groupRemaining, reserve, settleAttempt, setBudgetLimit } from "../storage/yahoo-budget.js";
export { probe, type ProbeResult } from "./yahoo-probe.js";

export interface CommandOptions extends RunYahooOptions {
  dryRun?: boolean;
}

export interface CommandResult {
  id: string;
  parts: Array<{ id: string; status: string; required?: boolean; reasons?: string[] }>;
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
      const projected = await project(db, report.runId, scopeKey);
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
  if (outputs.includes("analytics")) {
    if (runs.some(({ report }) => report.status === "paused")) {
      parts.push({
        id: "analytics",
        status: "paused",
        required: true,
        reasons: ["archive paused before warehouse build"],
      });
      if (!exitCode) exitCode = 2;
    } else {
      try {
        const db = await sqliteDatabase();
        const input = freezeInput(
          db,
          runs.map(({ report }) => report.runId),
        );
        const built = await buildWarehouse(input.id);
        parts.push({ id: built.id, status: built.status, required: true, reasons: built.reasons });
        if (built.status === "failed") exitCode = 1;
      } catch (error) {
        parts.push({
          id: "analytics",
          status: "failed",
          required: true,
          reasons: [String(error instanceof Error ? error.message : error)],
        });
        exitCode = 1;
      }
    }
  }
  return { parts, exitCode };
}

async function executeGroup(
  entries: Awaited<ReturnType<typeof readGroupEntries>>,
  groupId: string,
  options: CommandOptions,
): Promise<CommandResult> {
  const db = await sqliteDatabase();
  const byId = new Map<string, RunReport>();
  const { signal } = options;
  if (options.maxRequests !== undefined || options.maxBytes !== undefined) {
    const scope = "group:" + groupId;
    const prior = db.prepare("SELECT max_requests,max_bytes FROM yahoo_budget_limits WHERE scope=?").get(scope);
    setBudgetLimit(db, scope, {
      maxRequests: options.maxRequests === undefined ? prior?.max_requests : options.maxRequests,
      maxBytes: options.maxBytes === undefined ? prior?.max_bytes : options.maxBytes,
    });
  }
  const queue = [...entries];
  const dispatched = new Set<string>();
  while (queue.length) {
    const entry = queue.shift()!;
    if (entry.kind === "probe") {
      if (entry.status === "complete") continue;
      const remaining = groupRemaining(db, entry.runId);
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
      let last: string | undefined;
      let retryAt = 0;
      const startIndex = Number(
        db.prepare("SELECT probe_prefix FROM yahoo_scope_results WHERE run_id=?").get(entry.runId).probe_prefix,
      );
      const result = await probe(market, {
        ...options,
        ...remaining,
        startIndex,
        onAttempt: (host) => {
          const at = now();
          const until = Number(
            db.prepare("SELECT retry_at_ms FROM yahoo_host_retry_at WHERE host=?").get(host)?.retry_at_ms ?? 0,
          );
          if (until > at) {
            retryAt = until;
            throw Object.assign(new Error("YAHOO_HOST_COOLDOWN"), { retryAfterMs: until - at });
          }
          last = reserve(
            db,
            { runId: entry.runId, key: entry.key, market, generation: 1, owner: groupId, expiresAt: at + 60_000 },
            host,
            at,
          );
        },
        onThrottle: (host, until) => {
          retryAt = until;
          db.prepare(
            `INSERT INTO yahoo_host_retry_at(host,retry_at_ms) VALUES (?,?)
            ON CONFLICT(host) DO UPDATE SET retry_at_ms=MAX(retry_at_ms,excluded.retry_at_ms)`,
          ).run(host, until);
        },
      });
      if (last) settleAttempt(db, last, 0, result.bytes);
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
    const dispatchSlice = queue.length ? { remaining: 1, yielded: false } : undefined;
    const report = await resumeYahooFull(entry.runId, {
      ...options,
      dispatchSlice,
      continuingSlice: dispatched.has(entry.runId),
    });
    dispatched.add(entry.runId);
    if (dispatchSlice?.yielded) {
      queue.push(entry);
      continue;
    }
    byId.set(entry.runId, report);
    await updateGroupResult(groupId, entry.runId, {
      status: outcomeFor(report),
      required: entry.required,
      reasons: reportReasons(report),
    });
  }
  const results = await readGroupResults(groupId);
  const total = settle(results);
  const nonProbeEntries = entries.filter((entry) => entry.kind !== "probe");
  const reports = nonProbeEntries.map((entry) => byId.get(entry.runId)!);
  const output = nonProbeEntries.length
    ? await applyOutputs(
        {
          outputs: nonProbeEntries
            .flatMap((entry) => entry.manifest.outputs ?? [])
            .filter((value, index, all) => all.indexOf(value) === index),
        },
        reports.map((report, index) => ({ report, scopeKey: nonProbeEntries[index]?.key ?? report.runId })),
      )
    : { parts: [], exitCode: 0 };
  const exitCode = (output.exitCode === 1 || total.exitCode === 1 ? 1 : Math.max(output.exitCode, total.exitCode)) as
    | 0
    | 1
    | 2;
  return {
    id: groupId,
    status: exitCode === 1 ? "failed" : output.exitCode === 2 && total.status === "complete" ? "limited" : total.status,
    parts: [
      ...results.map((part) => ({ id: part.id, status: part.status, required: part.required, reasons: part.reasons })),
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
  if (options.timeBudgetMs != null) {
    const deadline = AbortSignal.timeout(options.timeBudgetMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    options = { ...options, signal, timeBudgetMs: undefined };
  }
  if ("resume" in input) {
    if (options.dryRun) throw new Error("dryRun cannot resume a run");
    const entries = await readGroupEntries(input.resume);
    if (entries.length) return executeGroup(entries, input.resume, options);
    const db = await sqliteDatabase();
    const parent = db.prepare("SELECT group_id,kind FROM yahoo_scope_results WHERE run_id=?").get(input.resume);
    if (parent?.kind === "probe") {
      const groupId = String(parent.group_id);
      const child = (await readGroupEntries(groupId)).filter((entry) => entry.runId === input.resume);
      return executeGroup(child, groupId, options);
    }
    const report = await resumeYahooFull(input.resume, options);
    if (parent)
      await updateGroupResult(String(parent.group_id), report.runId, {
        status: outcomeFor(report),
        required: true,
        reasons: reportReasons(report),
      });
    const stored = await getYahooRun(report.runId);
    const scopeKey = stored.manifest.symbols?.[0]
      ? `symbol:${stored.manifest.symbols[0].toUpperCase()}`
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
  const validated = validateManifest(input);
  if (options.maxRequests != null) validated.maxRequests = options.maxRequests;
  if (options.maxBytes != null) validated.maxBytes = options.maxBytes;
  const now = options.now ?? Date.now;
  const scopes = planScopes(validated, now());
  if (!scopes.length) throw new Error("manifest produced no Yahoo scopes");
  if (validated.outputs?.includes("analytics") && !(await checkWarehouse())) {
    return {
      id: "",
      status: "failed",
      parts: [],
      exitCode: 1,
      reasons: ["analytics output requires the optional warehouse runtime before any network request"],
    };
  }
  if (options.dryRun) {
    const plan = planYahooFull(validated, now());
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
      analyticsAvailable: validated.outputs?.includes("analytics") ? await checkWarehouse() : undefined,
    };
  }
  if (scopes.length === 1 && scopes[0].kind !== "probe") {
    const report = await runYahooFull(scopes[0].manifest, options);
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
  const group = await createGroup(
    scopes,
    start,
    undefined,
    undefined,
    (db, scope, groupId, runId) => {
      insertYahooRun(db, runId, prepareRun(db, scope.manifest, start, groupId));
    },
    options.onPlanned,
  );
  const entries = await readGroupEntries(group.id);
  for (const entry of entries) {
    if (entry.kind !== "probe") await options.onCreated?.(entry.runId);
  }
  return executeGroup(entries, group.id, options);
}

// Schedules are opt-in. Their identity excludes the ceilings so raising a
// limit continues the original run instead of silently resetting its budget.
export async function schedule(input: Manifest, options: CommandOptions, cycles = 1): Promise<CommandResult> {
  const manifest = validateManifest(input);
  if (!manifest.regions?.length && !manifest.universe?.length)
    throw new Error("schedule requires an explicit market or universe");
  if (options.maxRequests == null && options.maxBytes == null) throw new Error("schedule requires a budget");
  const db = await sqliteDatabase();
  const now = options.now ?? Date.now;
  const key = createHash("sha256")
    .update(JSON.stringify({ ...manifest, maxRequests: undefined, maxBytes: undefined }))
    .digest("hex");
  const prior = db.prepare("SELECT resume_id,next_at FROM yahoo_schedules WHERE schedule_key=?").get(key);
  let id = prior?.resume_id as string | undefined;
  let due = Number(prior?.next_at ?? 0);
  const save = db.prepare(`INSERT INTO yahoo_schedules(schedule_key,resume_id,next_at,cycles)
    VALUES(?,?,?,?) ON CONFLICT(schedule_key) DO UPDATE SET resume_id=excluded.resume_id,
    next_at=excluded.next_at,cycles=cycles+excluded.cycles`);
  const claim = db.prepare(`INSERT INTO yahoo_schedules(schedule_key,resume_id,next_at,cycles)
    VALUES(?,?,0,0) ON CONFLICT(schedule_key) DO UPDATE SET resume_id=excluded.resume_id,next_at=0
    WHERE resume_id IS NULL AND next_at<=?`);
  class AlreadyScheduled extends Error {}
  let result: CommandResult | undefined;
  for (let cycle = 0; cycle < cycles; cycle++) {
    if (!id && now() < due && !cycle) {
      return { id: key, status: "paused", exitCode: 2, retryAt: new Date(due).toISOString(), parts: [] };
    }
    if (due > now() && !id) await wait(due - now(), undefined, { signal: options.signal });
    try {
      result = await execute(id ? { resume: id } : manifest, {
        ...options,
        drainDepth: true,
        onPlanned: (value) => {
          // This runs in the transaction that creates every scope and its budget.
          if (!claim.run(key, value, now()).changes) throw new AlreadyScheduled();
        },
      });
    } catch (error) {
      if (
        !(error instanceof AlreadyScheduled) &&
        !(error instanceof Error && error.message.startsWith("yahoo run already in progress:"))
      )
        throw error;
      const current = db.prepare("SELECT resume_id FROM yahoo_schedules WHERE schedule_key=?").get(key);
      return { id: String(current?.resume_id ?? key), status: "paused", exitCode: 2, parts: [] };
    }
    const reports = result.reports ?? (result.report ? [result.report] : []);
    const paused = result.status === "paused" || reports.some((r) => r.status === "paused");
    id = paused ? result.id : undefined;
    const retry = reports.map((r) => Date.parse(r.retryAt ?? "")).filter((t) => t > now());
    due = paused ? (retry.length ? Math.min(...retry) : 0) : now() + 86_400_000;
    save.run(key, id ?? null, due, 1);
    if (result.exitCode === 1 || (paused && !due) || (!paused && manifest.streamSeconds)) break;
    if (paused && cycle + 1 < cycles) await wait(Math.max(0, due - now()), undefined, { signal: options.signal });
  }
  if (!result) throw new Error("schedule requires at least one cycle");
  return result;
}
