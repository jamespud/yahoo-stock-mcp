import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../storage/database.js";
import { withTransaction } from "../storage/database.js";

export interface WarehouseWorkerResult {
  id: string;
  state: string;
  data?: Record<string, unknown>;
}

export interface WarehousePartition {
  dataset: string;
  market: string;
  period: string;
  rows: number;
  bytes: number;
  digest: string;
  format: "parquet";
  relativePath: string;
  schema: string;
  sourceDigest?: string;
  reused?: boolean;
}

export interface WarehouseManifest extends Record<string, unknown> {
  id: string;
  inputId: string;
  libraryId: string;
  through: number;
  schema: 1;
  digest: string;
  stagingRoot?: string;
  rootPath?: string;
  partitions: WarehousePartition[];
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const QUANT_ROOT = resolve(PACKAGE_ROOT, "quant");

function pythonExecutable(): string {
  if (process.env.YAHOO_STOCK_MCP_PYTHON) return process.env.YAHOO_STOCK_MCP_PYTHON;
  const local = resolve(QUANT_ROOT, ".venv", "bin", "python");
  if (existsSync(local)) return local;
  return process.platform === "win32" ? "python" : "python3";
}

export function warehouseRoot(dbPath: string): string {
  if (process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT) return resolve(process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT);
  const resolved = resolve(dbPath);
  return join(dirname(resolved), `${basename(resolved)}-warehouse`);
}

export async function runWorker(
  op: "check" | "build" | "query",
  jobId: string,
  inputId: string,
  payload: Record<string, unknown> = {}
): Promise<WarehouseWorkerResult> {
  if (!["check", "build", "query"].includes(op)) throw new Error(`unsupported warehouse operation: ${op}`);
  const python = pythonExecutable();
  const db = process.env.YAHOO_STOCK_MCP_SQLITE_PATH ?? "";
  if (!db) throw new Error("YAHOO_STOCK_MCP_SQLITE_PATH is required");
  const parentId = typeof payload.parentId === "string" ? payload.parentId : "";
  const args = op === "check"
    ? ["-m", "stock_quant.warehouse", "check", db]
    : op === "build"
      ? ["-m", "stock_quant.warehouse", "build", db, jobId, inputId, ...(parentId ? [parentId] : [])]
      : ["-m", "stock_quant.warehouse", "query", db, jobId, JSON.stringify(payload)];
  const env = {
    ...process.env,
    PYTHONPATH: [resolve(QUANT_ROOT, "src"), process.env.PYTHONPATH].filter(Boolean).join(sep === "\\" ? ";" : ":"),
  };
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(python, args, { cwd: PACKAGE_ROOT, shell: false, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(stderr.trim() || `warehouse worker exited ${code}`));
      try {
        const parsed = JSON.parse(stdout.trim());
        resolvePromise({
          id: String(parsed.id ?? jobId),
          state: String(parsed.state ?? (parsed.digest ? "complete" : "complete")),
          data: parsed,
        });
      } catch {
        reject(new Error("warehouse worker returned invalid JSON"));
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

function inside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

function verifyStagedManifest(manifest: WarehouseManifest, stagingRoot: string): void {
  if (manifest.schema !== 1) throw new Error("unsupported warehouse manifest schema");
  if (!manifest.id || !manifest.inputId || !Number.isInteger(manifest.through) || manifest.through < 0) {
    throw new Error("invalid warehouse manifest identity");
  }
  if (!/^[a-f0-9]{64}$/.test(String(manifest.digest ?? ""))) throw new Error("invalid warehouse manifest digest");
  if (!inside(warehouseRoot(process.env.YAHOO_STOCK_MCP_SQLITE_PATH!), stagingRoot)) {
    throw new Error("warehouse staging root escapes the configured root");
  }
  if (!Array.isArray(manifest.partitions)) throw new Error("warehouse manifest has no partitions");
  const seen = new Set<string>();
  const digestLines: string[] = [];
  for (const partition of manifest.partitions) {
    const key = `${partition.dataset}/${partition.market}/${partition.period}`;
    if (seen.has(key)) throw new Error(`duplicate warehouse partition: ${key}`);
    seen.add(key);
    digestLines.push(`${key}:${partition.digest}`);
    if (partition.format !== "parquet" || !partition.relativePath || !Number.isInteger(partition.rows) || partition.rows < 0) {
      throw new Error("invalid warehouse partition metadata");
    }
    const path = resolve(stagingRoot, partition.relativePath);
    if (!inside(stagingRoot, path)) throw new Error("warehouse partition path escapes staging root");
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== partition.bytes) throw new Error(`warehouse partition size mismatch: ${partition.relativePath}`);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (digest !== partition.digest) throw new Error(`warehouse partition digest mismatch: ${partition.relativePath}`);
    if (typeof partition.schema !== "string" || !partition.schema) throw new Error("warehouse partition schema is missing");
  }
  const calculated = createHash("sha256").update(digestLines.sort().join("\n")).digest("hex");
  if (calculated !== manifest.digest) throw new Error("warehouse manifest digest mismatch");
}

export async function buildWarehouse(inputId: string, requestedJobId?: string): Promise<{ id: string; status: "complete" | "failed"; required: boolean; reasons: string[] }> {
  const jobId = requestedJobId?.trim() || "gen-" + randomUUID();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(jobId)) {
    return { id: jobId, status: "failed", required: true, reasons: ["invalid warehouse job id"] };
  }
  const dbPath = process.env.YAHOO_STOCK_MCP_SQLITE_PATH ?? "";
  if (!dbPath) return { id: jobId, status: "failed", required: true, reasons: ["YAHOO_STOCK_MCP_SQLITE_PATH is required"] };
  // A committed generation is durable even if the optional Python runtime is
  // later unavailable. Returning the original result is the resume contract.
  let committed: DatabaseSync | null = null;
  try {
    committed = new DatabaseSync(dbPath, { readOnly: true });
    const existingGeneration = committed.prepare("SELECT id,input_id FROM yahoo_generations WHERE id = ?").get(jobId) as any;
    if (existingGeneration?.id) {
      if (String(existingGeneration.input_id) !== inputId) {
        return { id: jobId, status: "failed", required: true, reasons: ["warehouse job id belongs to another input"] };
      }
      return { id: jobId, status: "complete", required: true, reasons: [] };
    }
  } catch { /* schema or database may be absent before the first migration */ } finally {
    committed?.close();
  }
  if (!(await checkWarehouse())) {
    return { id: jobId, status: "failed", required: true, reasons: ["warehouse runtime unavailable: Python >=3.12, pyarrow >=21,<27 and duckdb >=1.3,<2 are required"] };
  }
  let stagingRoot = "";
  let finalRoot = "";
  let jobRecorded = false;
  let moved = false;
  let expectedParent: string | null = null;
  try {
    const readDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const latest = readDb.prepare("SELECT id FROM yahoo_generations ORDER BY created_at DESC, id DESC LIMIT 1").get() as any;
      expectedParent = latest?.id == null ? null : String(latest.id);
    } catch {
      expectedParent = null;
    } finally {
      readDb.close();
    }
    const jobConn = openDatabase(dbPath);
    try {
      const now = new Date().toISOString();
      jobConn.db.prepare(
        `INSERT INTO yahoo_generation_jobs(job_id,input_id,state,created_at) VALUES (?,?,?,?)
         ON CONFLICT(job_id) DO UPDATE SET input_id=excluded.input_id, state='staging'`
      ).run(jobId, inputId, "staging", now);
      jobRecorded = true;
    } finally {
      jobConn.close();
    }
    rmSync(join(warehouseRoot(dbPath), ".staging", jobId), { recursive: true, force: true });
    const worker = await runWorker("build", jobId, inputId, { parentId: expectedParent ?? "" });
    const manifest = worker.data as unknown as WarehouseManifest;
    if (!manifest || manifest.id !== jobId || manifest.inputId !== inputId) throw new Error("warehouse worker returned the wrong manifest");
    if (String(manifest.parentId ?? "") !== String(expectedParent ?? "")) throw new Error("warehouse worker returned the wrong parent generation");
    stagingRoot = String(manifest.stagingRoot ?? "");
    if (!stagingRoot) throw new Error("warehouse worker did not return a staging root");
    stagingRoot = resolve(stagingRoot);
    verifyStagedManifest(manifest, stagingRoot);
    const root = warehouseRoot(dbPath);
    finalRoot = join(root, "generations", jobId);
    if (existsSync(finalRoot)) throw new Error(`warehouse generation already exists: ${jobId}`);
    mkdirSync(dirname(finalRoot), { recursive: true });
    renameSync(stagingRoot, finalRoot);
    moved = true;
    const storedManifest: WarehouseManifest = { ...manifest, rootPath: finalRoot };
    delete storedManifest.stagingRoot;
    const manifestPath = join(finalRoot, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(storedManifest, null, 2) + "\n", "utf8");
    const now = new Date().toISOString();
    const conn = openDatabase(dbPath);
    try {
      withTransaction(conn, () => {
        const input = conn.db.prepare("SELECT through,library_id FROM yahoo_inputs WHERE id = ?").get(inputId) as any;
        if (!input) throw new Error(`input manifest not found: ${inputId}`);
        if (Number(input.through) !== Number(storedManifest.through)) throw new Error("warehouse manifest watermark does not match its frozen input");
        if (String(input.library_id) !== String(storedManifest.libraryId)) throw new Error("warehouse manifest library does not match its frozen input");
        const latest = conn.db.prepare("SELECT id FROM yahoo_generations ORDER BY created_at DESC, id DESC LIMIT 1").get() as any;
        if (String(latest?.id ?? "") !== String(expectedParent ?? "")) throw new Error("STALE_PARENT");
        conn.db.prepare(
          `INSERT INTO yahoo_generation_jobs(job_id,input_id,state,created_at) VALUES (?,?,?,?)
           ON CONFLICT(job_id) DO UPDATE SET input_id=excluded.input_id, state='staged'`
        ).run(jobId, inputId, "staged", now);
        conn.db.prepare(
          `INSERT INTO yahoo_generations(id,input_id,parent_id,through,build_version,created_at)
           VALUES (?,?,?,?,?,?)`
        ).run(jobId, inputId, expectedParent, Number(input.through), "2026-12-24.v1", now);
        conn.db.prepare(
          `INSERT INTO yahoo_warehouse_manifests
           (generation_id,input_id,root_path,manifest_path,manifest_json,manifest_digest,schema,created_at)
           VALUES (?,?,?,?,?,?,?,?)`
        ).run(jobId, inputId, finalRoot, manifestPath, JSON.stringify(storedManifest), storedManifest.digest, 1, now);
        const legacy = conn.db.prepare(
          `INSERT INTO yahoo_generation_partitions(generation_id,dataset,market,period,row_count,digest)
           VALUES (?,?,?,?,?,?)`
        );
        const files = conn.db.prepare(
          `INSERT INTO yahoo_generation_files
           (generation_id,dataset,market,period,row_count,file_bytes,digest,format,relative_path,schema_json,source_digest)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`
        );
        for (const partition of storedManifest.partitions) {
          legacy.run(jobId, partition.dataset, partition.market, partition.period, partition.rows, partition.digest);
          files.run(
            jobId, partition.dataset, partition.market, partition.period, partition.rows,
            partition.bytes, partition.digest, partition.format, partition.relativePath, partition.schema,
            partition.sourceDigest ?? null
          );
        }
        conn.db.prepare("UPDATE yahoo_generation_jobs SET state = 'committed' WHERE job_id = ?").run(jobId);
      });
    } finally {
      conn.close();
    }
    return { id: jobId, status: "complete", required: true, reasons: [] };
  } catch (error) {
    if (jobRecorded) {
      try {
        const failedDb = openDatabase(dbPath);
        try {
          failedDb.db.prepare("UPDATE yahoo_generation_jobs SET state = 'failed' WHERE job_id = ?").run(jobId);
        } finally {
          failedDb.close();
        }
      } catch { /* best effort; the original failure is preserved */ }
    }
    if (moved && finalRoot) rmSync(finalRoot, { recursive: true, force: true });
    else if (!moved && stagingRoot) rmSync(stagingRoot, { recursive: true, force: true });
    else rmSync(join(warehouseRoot(dbPath), ".staging", jobId), { recursive: true, force: true });
    return {
      id: jobId,
      status: "failed",
      required: true,
      reasons: [String(error instanceof Error ? error.message : error)],
    };
  }
}

export async function queryWarehouse(generationId: string, request: unknown): Promise<Record<string, unknown>> {
  const dbPath = process.env.YAHOO_STOCK_MCP_SQLITE_PATH ?? "";
  let resolved = generationId;
  let readerId: string | null = null;
  if (dbPath) {
    const conn = openDatabase(dbPath);
    try {
      if (generationId === "latest") {
        const latest = conn.db.prepare("SELECT id FROM yahoo_generations ORDER BY created_at DESC, id DESC LIMIT 1").get() as any;
        if (latest?.id) resolved = String(latest.id);
      }
      const exists = conn.db.prepare("SELECT 1 FROM yahoo_generations WHERE id = ?").get(resolved);
      if (exists) {
        readerId = randomUUID();
        conn.db.prepare(
          "INSERT INTO yahoo_generation_readers(reader_id,generation_id,created_at) VALUES (?,?,?)"
        ).run(readerId, resolved, new Date().toISOString());
      }
    } catch { /* the worker returns the authoritative missing-schema error */ } finally {
      conn.close();
    }
  }
  try {
    const result = await runWorker("query", resolved, resolved, request as Record<string, unknown>);
    if (!result.data) throw new Error("warehouse query returned no result");
    return result.data;
  } finally {
    if (dbPath && readerId) {
      try {
        const conn = openDatabase(dbPath);
        try {
          conn.db.prepare("UPDATE yahoo_generation_readers SET released_at = ? WHERE reader_id = ?")
            .run(new Date().toISOString(), readerId);
        } finally {
          conn.close();
        }
      } catch { /* reader release is best effort after query completion */ }
    }
  }
}
