import { planYahooFull, resumeYahooFull, runYahooFull, validateManifest, type RunYahooOptions } from "./yahoo-full.service.js";
import { planScopes, type ScopePlan } from "./yahoo-scopes.js";
import {
  createGroup,
  readGroupEntries,
  readGroupResults,
  replaceGroupRun,
  settle,
  updateGroupResult,
  type Outcome,
  type Result,
} from "../storage/yahoo-scopes.js";
import { checkWarehouse, buildWarehouse } from "../quant/warehouse.js";
import { getYahooRun } from "../storage/yahoo-full.js";
import { freezeInput } from "../storage/yahoo-input.js";
import { sqliteDatabase } from "../storage/sqlite.js";
import { project } from "./yahoo-project.js";
import { makeTask, type Manifest, type RunReport, type YahooTask } from "../providers/yahoo-contracts.js";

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
  if (report.status === "paused") reasons.push(report.retryAt ? `retry at ${report.retryAt}` : "paused for budget or interruption");
  return reasons;
}

function probeTasks(market: string, manifest: Manifest): YahooTask[] {
  const region = market.toUpperCase();
  const lang = manifest.lang ?? "en-US";
  const scopeKey = `probe:${region}`;
  return [
    makeTask({
      dataset: "probe",
      scopeKey,
      variant: "market-summary",
      request: { host: "query1.finance.yahoo.com", method: "GET", path: "/v6/finance/quote/marketSummary", query: { lang, region }, purpose: "business" },
    }),
    makeTask({
      dataset: "probe",
      scopeKey,
      variant: "market-time",
      request: { host: "query1.finance.yahoo.com", method: "GET", path: "/v6/finance/markettime", query: { market: region, lang, region }, purpose: "business" },
    }),
  ];
}

export interface ProbeResult {
  market: string;
  status: "complete" | "limited" | "paused" | "failed" | "unverified";
  businessWrites: number;
  diagnostics: string[];
  checks?: Array<{ variant: string; status: number | "unverified"; host: string; path: string }>;
  bytes?: number;
}

export async function probe(market: string, options: RunYahooOptions = {}): Promise<ProbeResult> {
  const validated = market.trim().toUpperCase();
  if (!validated) return { market, status: "failed", businessWrites: 0, diagnostics: ["market is required"] };
  const manifest = validateManifest({ probeMarkets: [validated], includeDiscovery: false });
  const tasks = probeTasks(validated, manifest);
  const checks: Array<{ variant: string; status: number | "unverified"; host: string; path: string }> = [];
  const diagnostics: string[] = [];
  let failed = false;
  let bytes = 0;
  if (options.transport) {
    for (const task of tasks) {
      if (options.maxRequests != null && checks.length >= options.maxRequests) {
        diagnostics.push(`probe request budget reached at ${options.maxRequests}`);
        break;
      }
      try {
        const capture = await options.transport.capture(task, { runId: "probe", dynamic: false });
        bytes += capture.byteLength;
        checks.push({ variant: task.variant, status: capture.status, host: capture.host, path: capture.path });
        if (capture.status < 200 || capture.status >= 500) failed = true;
        else if (capture.status >= 400) diagnostics.push(`${task.variant} returned HTTP ${capture.status}`);
        if (options.maxBytes != null && bytes > options.maxBytes) {
          diagnostics.push(`probe byte budget reached at ${options.maxBytes}`);
          break;
        }
      } catch (error) {
        failed = true;
        checks.push({ variant: task.variant, status: "unverified", host: task.request.host, path: task.request.path });
        diagnostics.push(`${task.variant}: ${String(error instanceof Error ? error.message : error)}`);
      }
    }
  } else {
    for (const task of tasks) {
      checks.push({ variant: task.variant, status: "unverified", host: task.request.host, path: task.request.path });
    }
    diagnostics.push("catalog probe prepared; supply a transport for live interface evidence");
  }
  return {
    market: validated,
    status: failed ? "failed" : diagnostics.some((item) => /HTTP|budget/.test(item)) ? "limited" : options.transport ? "complete" : "unverified",
    businessWrites: 0,
    diagnostics,
    checks,
    bytes,
  };
}

async function applyOutputs(
  manifest: Manifest,
  runs: Array<{ report: RunReport; scopeKey: string }>
): Promise<{ parts: CommandResult["parts"]; exitCode: 0 | 1 | 2 }> {
  const parts: CommandResult["parts"] = [];
  let exitCode: 0 | 1 | 2 = 0;
  const outputs = manifest.outputs ?? ["archive"];
  if (outputs.includes("standard")) {
    const db = await sqliteDatabase();
    for (const { report, scopeKey } of runs) {
      if (report.status === "paused") {
        parts.push({ id: `project:${report.runId}`, status: "paused", required: true, reasons: ["archive paused"] });
        exitCode = Math.max(exitCode, 2) as 0 | 1 | 2;
        continue;
      }
      const projected = await project(db, report.runId, scopeKey);
      parts.push({ id: `project:${report.runId}`, status: projected.status, required: true, reasons: projected.reasons });
      if (projected.status === "failed") exitCode = 1;
      else if (projected.status === "paused" && exitCode === 0) exitCode = 2;
    }
  }
  if (outputs.includes("analytics")) {
    if (runs.some(({ report }) => report.status === "paused")) {
      parts.push({ id: "analytics", status: "paused", required: true, reasons: ["archive paused before warehouse build"] });
      exitCode = Math.max(exitCode, 2) as 0 | 1 | 2;
    } else {
      try {
        const db = await sqliteDatabase();
        const input = freezeInput(db, runs.map(({ report }) => report.runId));
        const built = await buildWarehouse(input.id);
        parts.push({ id: built.id, status: built.status, required: true, reasons: built.reasons });
        if (built.status === "failed") exitCode = 1;
      } catch (error) {
        parts.push({ id: "analytics", status: "failed", required: true, reasons: [String(error instanceof Error ? error.message : error)] });
        exitCode = 1;
      }
    }
  }
  return { parts, exitCode };
}

async function executeGroup(entries: Awaited<ReturnType<typeof readGroupEntries>>, groupId: string, options: CommandOptions): Promise<CommandResult> {
  const reports: RunReport[] = [];
  const parts: CommandResult["parts"] = [];
  for (const entry of entries) {
    if (entry.kind === "probe") {
      const result = await probe(entry.key.replace(/^probe:/, ""), options);
      const outcome: Outcome = result.status === "unverified" ? "limited" : result.status;
      await updateGroupResult(groupId, entry.runId, { status: outcome, required: false, reasons: result.diagnostics });
      parts.push({ id: entry.runId, status: outcome, required: false, reasons: result.diagnostics });
      continue;
    }
    const report = await resumeYahooFull(entry.runId, options);
    reports.push(report);
    const outcome = outcomeFor(report);
    await updateGroupResult(groupId, entry.runId, { status: outcome, required: entry.required, reasons: reportReasons(report) });
    parts.push({ id: entry.runId, status: outcome, required: entry.required, reasons: reportReasons(report) });
  }
  const results = await readGroupResults(groupId);
  const total = settle(results);
  const nonProbeEntries = entries.filter((entry) => entry.kind !== "probe");
  const output = await applyOutputs(
    { outputs: nonProbeEntries.flatMap((entry) => entry.manifest.outputs ?? []).filter((value, index, all) => all.indexOf(value) === index) },
    reports.map((report, index) => ({ report, scopeKey: nonProbeEntries[index]?.key ?? report.runId }))
  );
  const exitCode = (output.exitCode === 1 || total.exitCode === 1 ? 1 : Math.max(output.exitCode, total.exitCode)) as 0 | 1 | 2;
  return {
    id: groupId,
    status: exitCode === 1 ? "failed" : total.status,
    parts: [
      ...results.map((part) => ({ id: part.id, status: part.status, required: part.required, reasons: part.reasons })),
      ...output.parts,
    ],
    exitCode,
    reports,
  };
}

export async function execute(input: Manifest | { resume: string }, options: CommandOptions = {}): Promise<CommandResult> {
  if ("resume" in input) {
    if (options.dryRun) throw new Error("dryRun cannot resume a run");
    let entries: Awaited<ReturnType<typeof readGroupEntries>> = [];
    try {
      entries = await readGroupEntries(input.resume);
    } catch {
      entries = [];
    }
    if (entries.length) return executeGroup(entries, input.resume, options);
    const report = await resumeYahooFull(input.resume, options);
    const stored = await getYahooRun(report.runId);
    const scopeKey = stored.manifest.symbols?.[0] ? `symbol:${stored.manifest.symbols[0].toUpperCase()}`
      : stored.manifest.regions?.[0] ? `market:${stored.manifest.regions[0].toUpperCase()}` : report.runId;
    const output = await applyOutputs(stored.manifest, [{ report, scopeKey }]);
    const baseExit = exitCodeFor(report.status, report.tasks.failed ?? 0);
    const exitCode = (output.exitCode === 1 || baseExit === 1 ? 1 : Math.max(output.exitCode, baseExit)) as 0 | 1 | 2;
    return {
      ...report,
      id: report.runId,
      parts: [
        { id: report.runId, status: report.status },
        ...output.parts,
      ],
      exitCode,
      report,
    };
  }
  const validated = validateManifest(input);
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
      id: report.runId,
      parts: [
        { id: report.runId, status: outcomeFor(report), required: true, reasons: reportReasons(report) },
        ...output.parts,
      ],
      exitCode,
      report,
    };
  }
  const group = await createGroup(scopes, now());
  const parts: CommandResult["parts"] = [];
  const reports: RunReport[] = [];
  for (let index = 0; index < scopes.length; index++) {
    const scope = scopes[index];
    const placeholder = group.runIds[index];
    if (scope.kind === "probe") {
      const result = await probe(scope.key.replace(/^probe:/, ""), options);
      const probeOutcome: Outcome = result.status === "unverified" ? "limited" : result.status;
      await replaceGroupRun(group.id, placeholder, `probe:${scope.key}`, { status: probeOutcome, required: false, reasons: result.diagnostics });
      parts.push({ id: `probe:${scope.key}`, status: result.status, required: false, reasons: result.diagnostics });
      continue;
    }
    const report = await runYahooFull(scope.manifest, options);
    reports.push(report);
    const outcome = outcomeFor(report);
    await replaceGroupRun(group.id, placeholder, report.runId, {
      status: outcome,
      required: true,
      reasons: reportReasons(report),
    });
    parts.push({ id: report.runId, status: outcome, required: true, reasons: reportReasons(report) });
  }
  const results = await readGroupResults(group.id);
  const total = settle(results);
  const output = await applyOutputs(validated, reports.map((report, index) => ({ report, scopeKey: scopes.filter((scope) => scope.kind !== "probe")[index]?.key ?? report.runId })));
  const exitCode = (output.exitCode === 1 || total.exitCode === 1 ? 1 : Math.max(output.exitCode, total.exitCode)) as 0 | 1 | 2;
  return {
    id: group.id,
    status: exitCode === 1 ? "failed" : total.status,
    parts: [
      ...results.map((part) => ({ id: part.id, status: part.status, required: part.required, reasons: part.reasons })),
      ...output.parts,
    ],
    exitCode,
    reports,
  };
}
