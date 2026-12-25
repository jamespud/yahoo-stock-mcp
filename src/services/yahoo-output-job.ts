import { randomUUID } from "node:crypto";
import { buildWarehouse, warehouseJobActive } from "../quant/warehouse.js";
import { freezeInput } from "../storage/yahoo-input.js";
import { sqliteDatabase } from "../storage/sqlite.js";
import type { CommandResult } from "./yahoo-command.js";

type Build = ReturnType<typeof buildWarehouse>;
const builds = new Map<string, Build>();

// The caller's deadline only bounds the wait. Publication owns a separate
// renewable lease, so a long build can finish between two MCP calls.
export async function buildSlice(inputId: string, jobId = "gen-" + randomUUID(), signal?: AbortSignal) {
  const key = JSON.stringify([process.env.YAHOO_STOCK_MCP_SQLITE_PATH, jobId, inputId]);
  const paused = {
    id: jobId,
    inputId,
    status: "paused" as const,
    required: true,
    reasons: ["warehouse publication pending"],
    progress: "building",
  };
  let task = builds.get(key);
  if (!task) {
    if (warehouseJobActive(jobId, inputId)) return paused;
    task = buildWarehouse(inputId, jobId).finally(() => builds.delete(key));
    builds.set(key, task);
  }
  if (!signal) return task;
  if (signal.aborted) return paused;
  let interrupt!: () => void;
  const stop = new Promise<typeof paused>((resolve) => {
    interrupt = () => resolve(paused);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  try {
    return await Promise.race([task, stop]);
  } finally {
    signal.removeEventListener("abort", interrupt);
  }
}

export async function warehouseOutput(
  id: string,
  signal?: AbortSignal,
  archive?: CommandResult,
): Promise<CommandResult | undefined> {
  const db = await sqliteDatabase();
  const lookup = db.prepare("SELECT * FROM yahoo_output_jobs WHERE request_id=?");
  let job = lookup.get(id);
  if (!job && !archive) return;
  if (job && !archive) {
    // A completed shallow universe can later be resumed for L2/L3. Keep
    // the prior generation addressable, then bind a new job to the next cut.
    const deeper = db
      .prepare(
        `SELECT 1 FROM yahoo_depth_queue q
     JOIN yahoo_inputs i ON i.id=? JOIN json_each(i.run_ids_json) r ON r.value=q.run_id
     WHERE q.expanded=0 AND EXISTS(SELECT 1 FROM yahoo_generations WHERE id=?)`,
      )
      .get(job.input_id, job.job_id);
    if (deeper) {
      db.prepare("UPDATE yahoo_output_jobs SET request_id=job_id WHERE request_id=? AND job_id=?").run(id, job.job_id);
      return;
    }
  }
  if (!job && archive) {
    const runs = archive.reports ?? (archive.report ? [archive.report] : []);
    if (!runs.length) return archive;
    if (archive.exitCode === 1) {
      archive.parts.push({
        id: "analytics",
        status: "failed",
        required: true,
        reasons: ["retry failed acquisition before freezing analytics"],
      });
      return archive;
    }
    if (archive.status === "paused" || runs.some((r) => r.status === "paused")) {
      archive.parts.push({
        id: "analytics",
        status: "paused",
        required: true,
        reasons: ["archive paused before warehouse build"],
      });
      return archive;
    }
    try {
      const input = freezeInput(
        db,
        runs.map((r) => r.runId),
      );
      db.prepare("INSERT INTO yahoo_output_jobs VALUES(?,?,?,?) ON CONFLICT(request_id) DO NOTHING").run(
        id,
        input.id,
        "gen-" + randomUUID(),
        JSON.stringify(archive),
      );
      job = lookup.get(id);
    } catch (error) {
      return {
        ...archive,
        status: "failed",
        exitCode: 1,
        parts: [...archive.parts, { id: "analytics", status: "failed", required: true, reasons: [String(error)] }],
      };
    }
  }
  const result: CommandResult = JSON.parse(job.archive_json);
  const built = await buildSlice(job.input_id, job.job_id, signal);
  result.parts.push(built);
  if (built.status === "failed") {
    result.exitCode = 1;
    result.status = "failed";
  }
  if (built.status === "paused") {
    result.resumeId = id;
    if (result.exitCode !== 1) {
      result.exitCode = 2;
      result.status = "paused";
    }
  }
  return result;
}
