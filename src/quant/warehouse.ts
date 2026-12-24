import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";

export interface WarehouseWorkerResult {
  id: string;
  state: string;
  data?: Record<string, unknown>;
}

export async function runWorker(
  op: "check" | "build" | "query",
  jobId: string,
  inputId: string,
  payload: Record<string, unknown> = {}
): Promise<WarehouseWorkerResult> {
  if (!["check", "build", "query"].includes(op)) throw new Error(`unsupported warehouse operation: ${op}`);
  const python = process.env.YAHOO_STOCK_MCP_PYTHON ?? "python3";
  const db = process.env.YAHOO_STOCK_MCP_SQLITE_PATH ?? "";
  if (op !== "check" && !db) throw new Error("YAHOO_STOCK_MCP_SQLITE_PATH is required");
  const args = op === "check"
    ? ["-m", "stock_quant.warehouse", "check", db]
    : op === "build"
      ? ["-m", "stock_quant.warehouse", "build", db, jobId, inputId]
      : ["-m", "stock_quant.warehouse", "query", db, jobId, JSON.stringify(payload)];
  const cwd = resolve(process.cwd(), "quant");
  const env = { ...process.env, PYTHONPATH: [resolve(process.cwd(), "quant/src"), process.env.PYTHONPATH].filter(Boolean).join(":") };
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(python, args, { cwd, shell: false, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(stderr || `warehouse worker exited ${code}`));
      try {
        const parsed = JSON.parse(stdout.trim());
        resolvePromise({ id: String(parsed.id ?? jobId), state: String(parsed.state ?? "complete"), data: parsed });
      } catch {
        resolvePromise({ id: jobId, state: "complete" });
      }
    });
  });
}

export async function checkWarehouse(): Promise<boolean> {
  try {
    const result = await runWorker("check", "check", "check");
    return result.state === "complete";
  } catch {
    return false;
  }
}

export async function buildWarehouse(inputId: string): Promise<{ id: string; status: "complete" | "failed"; required: boolean; reasons: string[] }> {
  const jobId = `warehouse-${randomUUID()}`;
  try {
    const result = await runWorker("build", jobId, inputId);
    return { id: result.id, status: result.state === "complete" ? "complete" : "failed", required: true, reasons: [] };
  } catch (error) {
    return { id: jobId, status: "failed", required: true, reasons: [String(error instanceof Error ? error.message : error)] };
  }
}

export async function queryWarehouse(generationId: string, request: unknown): Promise<Record<string, unknown>> {
  const result = await runWorker("query", generationId, generationId, request as Record<string, unknown>);
  return result.data ?? {};
}
