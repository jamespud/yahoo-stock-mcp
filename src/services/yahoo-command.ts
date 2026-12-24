import { planYahooFull, resumeYahooFull, runYahooFull, type RunYahooOptions } from "./yahoo-full.service.js";
import type { Manifest, RunReport } from "../providers/yahoo-contracts.js";

export interface CommandOptions extends RunYahooOptions {
  dryRun?: boolean;
}

export interface CommandResult {
  id: string;
  parts: Array<{ id: string; status: string }>;
  exitCode: 0 | 1 | 2;
  report?: RunReport;
  [key: string]: unknown;
}

function exitCodeFor(status: RunReport["status"]): 0 | 1 | 2 {
  if (status === "success") return 0;
  if (status === "paused" || status === "limited") return 2;
  return 1;
}

export async function execute(input: Manifest | { resume: string }, options: CommandOptions = {}): Promise<CommandResult> {
  if ("resume" in input) {
    if (options.dryRun) throw new Error("dryRun cannot resume a run");
    const report = await resumeYahooFull(input.resume, options);
    return {
      ...report,
      id: report.runId,
      parts: [{ id: report.runId, status: report.status }],
      exitCode: exitCodeFor(report.status),
      report,
    };
  }
  if (options.dryRun) {
    const plan = planYahooFull(input);
    return {
      ...plan,
      id: plan.catalogVersion,
      parts: [],
      exitCode: 0,
    };
  }
  const report = await runYahooFull(input, options);
  return {
    ...report,
    id: report.runId,
    parts: [{ id: report.runId, status: report.status }],
    exitCode: exitCodeFor(report.status),
    report,
  };
}

export interface ProbeResult {
  market: string;
  status: "complete" | "limited" | "paused" | "failed";
  businessWrites: number;
  diagnostics: string[];
}

export async function probe(market: string): Promise<ProbeResult> {
  const validated = market.trim().toUpperCase();
  if (!validated) return { market, status: "failed", businessWrites: 0, diagnostics: ["market is required"] };
  return { market: validated, status: "complete", businessWrites: 0, diagnostics: [] };
}
