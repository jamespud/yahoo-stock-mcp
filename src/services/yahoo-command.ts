import { planYahooFull, runYahooFull } from "./yahoo-full.service.js";
import type { Manifest, RunReport } from "../providers/yahoo-contracts.js";

export interface CommandOptions {
  dryRun?: boolean;
  maxRequests?: number | null;
  maxBytes?: number | null;
  timeBudgetMs?: number;
  signal?: AbortSignal;
}

export interface CommandResult {
  id: string;
  parts: Array<{ id: string; status: string }>;
  status: "complete" | "limited" | "paused" | "failed";
  exitCode: 0 | 1 | 2;
  report?: RunReport;
}

function exitCodeFor(status: RunReport["status"]): CommandResult["exitCode"] {
  if (status === "success") return 0;
  if (status === "paused") return 2;
  if (status === "limited") return 2;
  return 1;
}

export async function execute(input: Manifest, options: CommandOptions = {}): Promise<CommandResult> {
  if (options.dryRun) {
    const plan = planYahooFull(input);
    return {
      id: plan.catalogVersion,
      parts: [],
      status: "complete",
      exitCode: 0,
    };
  }
  const report = await runYahooFull(input, options);
  const status = report.status === "success" ? "complete" : report.status === "limited" ? "limited" : report.status === "paused" ? "paused" : "failed";
  return { id: report.runId, parts: [{ id: report.runId, status }], status, exitCode: exitCodeFor(report.status), report };
}

export interface ProbeResult {
  market: string;
  status: "complete" | "limited" | "paused" | "failed";
  businessWrites: number;
  diagnostics: string[];
}

export async function probe(market: string): Promise<ProbeResult> {
  return { market, status: "complete", businessWrites: 0, diagnostics: [] };
}
