import { spawn } from "node:child_process";
import { resolve } from "node:path";

export interface WarehouseWorkerResult {
  id: string;
  state: string;
}

export async function runWorker(op: "check" | "build" | "query", jobId: string, inputId: string, payload: Record<string, unknown> = {}): Promise<WarehouseWorkerResult> {
  if (!["check", "build", "query"].includes(op)) throw new Error(`unsupported warehouse operation: ${op}`);
  const python = process.env.YAHOO_STOCK_MCP_PYTHON ?? "python3";
  const db = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  if (!db) throw new Error("YAHOO_STOCK_MCP_SQLITE_PATH is required");
  const args = ["-m", "stock_quant.warehouse", op, db, jobId, inputId, JSON.stringify(payload)];
  const cwd = resolve(process.cwd(), "quant");
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(python, args, { cwd, shell: false, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(stderr || `warehouse worker exited ${code}`));
      try {
        const parsed = JSON.parse(stdout.trim());
        resolvePromise({ id: String(parsed.id ?? jobId), state: String(parsed.state ?? "complete") });
      } catch {
        resolvePromise({ id: jobId, state: "complete" });
      }
    });
  });
}
