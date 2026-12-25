import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { YAHOO_INPUT_VERSION } from "../storage/yahoo-input.js";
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

export function validJobId(id: string): boolean {
  return typeof id === "string" && /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(id)
    && !id.endsWith(".") && !/^(?:latest$|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/i.test(id);
}

// All paths below the configured root must be real directories. In particular
// a linked .staging or generations directory must never redirect cleanup.
function jobPath(root: string, area: ".staging" | "generations", id: string): string {
  const parent = join(root, area);
  const path = join(parent, id);
  for (const dir of [parent, path]) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("unsafe warehouse directory");
  }
  return path;
}

export async function runWorker(
  op: "check" | "build" | "query",
  jobId: string,
  inputId: string,
  payload: Record<string, unknown> = {},
  signal?: AbortSignal
): Promise<WarehouseWorkerResult> {
  if (!["check", "build", "query"].includes(op)) throw new Error(`unsupported warehouse operation: ${op}`);
  if (op === "build" && !validJobId(jobId)) throw new Error("invalid warehouse job id");
  const python = pythonExecutable();
  const db = process.env.YAHOO_STOCK_MCP_SQLITE_PATH ?? "";
  if (!db) throw new Error("YAHOO_STOCK_MCP_SQLITE_PATH is required");
  const parentId = typeof payload.parentId === "string" ? payload.parentId : "";
  if (op === "build" && parentId && !validJobId(parentId)) throw new Error("invalid warehouse parent id");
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
    signal?.throwIfAborted();
    // A Python launcher can spawn another process that inherits the pipes.
    // Killing only the launcher would keep 'close' blocked until it exits.
    const group = !!signal && process.platform !== "win32";
    const child = spawn(python, args, {
      cwd: PACKAGE_ROOT, shell: false, env, detached: group, stdio: ["ignore", "pipe", "pipe"],
    });
    const abort = () => {
      child.stdout.destroy();
      child.stderr.destroy();
      if (group && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); return; }
        catch { /* The group may have already exited. */ }
      }
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", abort, { once: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(signal.reason);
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

export async function checkWarehouse(signal?: AbortSignal): Promise<boolean> {
  try {
    const result = await runWorker("check", "check", "check", {}, signal);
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
    if (realpathSync(path) !== path) throw new Error("warehouse partition is linked");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== partition.bytes) throw new Error(`warehouse partition size mismatch: ${partition.relativePath}`);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (digest !== partition.digest) throw new Error(`warehouse partition digest mismatch: ${partition.relativePath}`);
    if (typeof partition.schema !== "string" || !partition.schema) throw new Error("warehouse partition schema is missing");
  }
  const calculated = createHash("sha256").update(digestLines.sort().join("\n")).digest("hex");
  if (calculated !== manifest.digest) throw new Error("warehouse manifest digest mismatch");
}

const LEASE_MS = 60_000;

export function warehouseJobActive(jobId: string, inputId?: string): boolean {
  const path = process.env.YAHOO_STOCK_MCP_SQLITE_PATH;
  if (!path || !validJobId(jobId) || !existsSync(path)) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const active = db.prepare("SELECT input_id FROM yahoo_active_generation_jobs WHERE job_id=?").get(jobId);
    return !!active && (inputId === undefined || active.input_id === inputId);
  } finally {
    db.close();
  }
}

// A process can die between the filesystem rename and SQLite COMMIT.
// Only move a matching, uncommitted generation out of the way. Never
// recursively delete a directory inherited from another process.
function recoverUnpublished(
  root: string, jobId: string, inputId: string, libraryId: string, previousOwner: string | null
): void {
  const finalRoot = jobPath(root, "generations", jobId);
  if (!existsSync(finalRoot)) return;
  const path = join(finalRoot, "manifest.json");
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error("unsafe warehouse manifest");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as WarehouseManifest;
  if (manifest.id !== jobId || manifest.inputId !== inputId || manifest.libraryId !== libraryId ||
      (previousOwner ? manifest.owner !== previousOwner :
        manifest.stagingRoot !== join(root, ".staging", jobId) && manifest.rootPath !== finalRoot)) {
    throw new Error("warehouse directory belongs to another job");
  }
  const quarantine = jobPath(root, ".staging", "interrupted-" + randomUUID());
  mkdirSync(dirname(quarantine), { recursive: true });
  renameSync(finalRoot, quarantine);
}

function renewLease(dbPath: string, jobId: string, owner: string): void {
  const conn = openDatabase(dbPath);
  try {
    const renewed = conn.db.prepare(
      `UPDATE yahoo_generation_leases SET expires_at_ms=?
       WHERE job_id=? AND owner=? AND expires_at_ms>?`
    ).run(Date.now() + LEASE_MS, jobId, owner, Date.now());
    if (!renewed.changes) throw new Error("warehouse job lease expired");
  } finally {
    conn.close();
  }
}

function publishedInput(db: DatabaseSync, inputId: string) {
  const input = db.prepare(`SELECT i.through,i.library_id,i.calendar_version,i.parser_version,i.mapping_version
    FROM yahoo_inputs i JOIN yahoo_library l ON l.id=1 AND i.library_id=l.library_id
    WHERE i.id=? AND i.schema=1`).get(inputId);
  if (!input) throw new Error("warehouse input missing or library mismatch");
  if ([input.calendar_version, input.parser_version, input.mapping_version].some(v => v !== YAHOO_INPUT_VERSION)) {
    throw new Error("unsupported warehouse input version");
  }
  return input;
}

// A resume must work offline without Python, but a generation row alone
// cannot establish that publication is still intact.
function verifyCommitted(db: DatabaseSync, jobId: string, inputId: string): void {
  const input = publishedInput(db, inputId);
  const row = db.prepare(`SELECT m.*,g.through,g.parent_id FROM yahoo_warehouse_manifests m
    JOIN yahoo_generations g ON g.id=m.generation_id AND g.input_id=m.input_id
    WHERE m.generation_id=? AND m.input_id=? AND m.schema=1`).get(jobId, inputId);
  if (!row) throw new Error("missing committed warehouse manifest");
  const manifest: WarehouseManifest = JSON.parse(String(row.manifest_json));
  const path = join(String(row.root_path), "manifest.json");
  if (manifest.id !== jobId || manifest.inputId !== inputId || manifest.libraryId !== input.library_id ||
      manifest.schema !== 1 || manifest.through !== input.through || manifest.through !== row.through ||
      manifest.parentId !== row.parent_id || manifest.rootPath !== row.root_path || manifest.digest !== row.manifest_digest ||
      row.manifest_path !== path || realpathSync(path) !== path ||
      !isDeepStrictEqual(manifest, JSON.parse(readFileSync(path, "utf8")))) {
    throw new Error("committed warehouse manifest mismatch");
  }
}

export async function buildWarehouse(inputId: string, requestedJobId?: string): Promise<{ id: string; status: "complete" | "failed"; required: boolean; reasons: string[] }> {
  const jobId = requestedJobId === undefined ? "gen-" + randomUUID() : requestedJobId;
  if (!validJobId(jobId)) {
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
      verifyCommitted(committed, jobId, inputId);
      return { id: jobId, status: "complete", required: true, reasons: [] };
    }
  } catch (error) {
    return { id: jobId, status: "failed", required: true, reasons: [String(error)] };
  } finally {
    committed?.close();
  }
  const owner = "attempt-" + randomUUID();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let root = "";
  let owned: { dev: number; ino: number } | undefined;
  let jobRecorded = false;
  let moved = false;
  try {
    const configured = warehouseRoot(dbPath);
    mkdirSync(configured, { recursive: true });
    root = realpathSync(configured);
    const stagingRoot = jobPath(root, ".staging", owner);
    const finalRoot = jobPath(root, "generations", jobId);
    const jobConn = openDatabase(dbPath);
    let expectedParent: string | null;
    try {
      expectedParent = withTransaction(jobConn, () => {
        const db = jobConn.db;
        const previous = db.prepare(
          `SELECT j.input_id,j.state,l.owner FROM yahoo_generation_jobs j
           LEFT JOIN yahoo_generation_leases l USING(job_id) WHERE j.job_id=?`
        ).get(jobId);
        if (previous && (previous.input_id !== inputId || previous.state === "committed" ||
            db.prepare("SELECT 1 FROM yahoo_active_generation_jobs WHERE job_id=?").get(jobId))) {
          throw new Error("warehouse job is active or belongs to another input");
        }
        if (db.prepare("SELECT 1 FROM yahoo_generations WHERE id=?").get(jobId)) {
          throw new Error("warehouse generation already committed");
        }
        if (!previous && (existsSync(jobPath(root, ".staging", jobId)) || existsSync(finalRoot))) {
          throw new Error("warehouse job directory already exists");
        }
        if (previous && existsSync(finalRoot)) {
          const input = db.prepare("SELECT library_id FROM yahoo_inputs WHERE id=?").get(inputId);
          if (!input) throw new Error("warehouse input missing");
          recoverUnpublished(root, jobId, inputId, String(input.library_id), previous.owner as string | null);
        }
        db.prepare(
          `INSERT INTO yahoo_generation_jobs(job_id,input_id,state,created_at) VALUES (?,?,'staging',?)
           ON CONFLICT(job_id) DO UPDATE SET state='staging',created_at=excluded.created_at`
        ).run(jobId, inputId, new Date().toISOString());
        db.prepare(
          `INSERT INTO yahoo_generation_leases(job_id,owner,expires_at_ms) VALUES (?,?,?)
           ON CONFLICT(job_id) DO UPDATE SET owner=excluded.owner,expires_at_ms=excluded.expires_at_ms`
        ).run(jobId, owner, Date.now() + LEASE_MS);
        const latest = db.prepare("SELECT id FROM yahoo_generations ORDER BY rowid DESC LIMIT 1").get();
        return latest ? String(latest.id) : null;
      });
      jobRecorded = true;
    } finally {
      jobConn.close();
    }
    const controller = new AbortController();
    let stagedAt: number | undefined;
    heartbeat = setInterval(() => {
      try {
        // The manifest is the worker's last write. A stuck interpreter
        // shutdown must not renew an unpublished generation indefinitely.
        if (existsSync(join(stagingRoot, "manifest.json"))) {
          stagedAt ??= Date.now();
          if (Date.now() - stagedAt >= LEASE_MS) throw new Error("warehouse worker stalled after staging");
        }
        renewLease(dbPath, jobId, owner);
      }
      catch (error) { controller.abort(error); }
    }, LEASE_MS / 4);
    if (!(await checkWarehouse(AbortSignal.any([controller.signal, AbortSignal.timeout(LEASE_MS)])))) {
      throw new Error("warehouse runtime unavailable: Python >=3.12, pyarrow >=21,<27 and duckdb >=1.3,<2 are required");
    }
    const worker = await runWorker("build", owner, inputId, { parentId: expectedParent ?? "" }, controller.signal);
    const manifest = worker.data as unknown as WarehouseManifest;
    if (!manifest || manifest.id !== owner || manifest.inputId !== inputId) throw new Error("warehouse worker returned the wrong manifest");
    if (String(manifest.parentId ?? "") !== String(expectedParent ?? "")) throw new Error("warehouse worker returned the wrong parent generation");
    if (manifest.stagingRoot !== stagingRoot || realpathSync(stagingRoot) !== stagingRoot) {
      throw new Error("warehouse worker returned the wrong staging root");
    }
    owned = lstatSync(stagingRoot);
    verifyStagedManifest(manifest, stagingRoot);
    const storedManifest: WarehouseManifest = { ...manifest, id: jobId, owner, rootPath: finalRoot };
    delete storedManifest.stagingRoot;
    const manifestPath = join(finalRoot, "manifest.json");
    const newManifest = join(stagingRoot, ".manifest-" + randomUUID());
    writeFileSync(newManifest, JSON.stringify(storedManifest, null, 2) + "\n", { flag: "wx" });
    renameSync(newManifest, join(stagingRoot, "manifest.json"));
    const now = new Date().toISOString();
    const conn = openDatabase(dbPath);
    try {
      withTransaction(conn, () => {
        const input = publishedInput(conn.db, inputId);
        if (Number(input.through) !== Number(storedManifest.through)) throw new Error("warehouse manifest watermark does not match its frozen input");
        if (String(input.library_id) !== String(storedManifest.libraryId)) throw new Error("warehouse manifest library does not match its frozen input");
        const latest = conn.db.prepare("SELECT id FROM yahoo_generations ORDER BY rowid DESC LIMIT 1").get() as any;
        if (String(latest?.id ?? "") !== String(expectedParent ?? "")) throw new Error("STALE_PARENT");
        if (!conn.db.prepare("SELECT 1 FROM yahoo_active_generation_jobs WHERE job_id=? AND owner=? AND input_id=?")
          .get(jobId, owner, inputId)) throw new Error("warehouse job lease expired");
        jobPath(root, "generations", jobId);
        if (existsSync(finalRoot)) throw new Error(`warehouse generation already exists: ${jobId}`);
        mkdirSync(dirname(finalRoot), { recursive: true });
        renameSync(stagingRoot, finalRoot);
        moved = true;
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
      owned = undefined;
    } finally {
      conn.close();
    }
    return { id: jobId, status: "complete", required: true, reasons: [] };
  } catch (error) {
    if (jobRecorded) {
      try {
        const failedDb = openDatabase(dbPath);
        try {
          failedDb.db.prepare(
            `UPDATE yahoo_generation_jobs SET state='failed' WHERE job_id=? AND state='staging'
             AND EXISTS (SELECT 1 FROM yahoo_generation_leases WHERE job_id=? AND owner=?)`
          ).run(jobId, jobId, owner);
        } finally {
          failedDb.close();
        }
      } catch { /* best effort; the original failure is preserved */ }
    }
    if (owned) {
      try {
        const path = jobPath(root, moved ? "generations" : ".staging", moved ? jobId : owner);
        const stat = lstatSync(path);
        if (stat.dev === owned.dev && stat.ino === owned.ino && realpathSync(path) === path) {
          rmSync(path, { recursive: true, force: true });
        }
      } catch { /* preserve the original failure and leave unverified directories alone */ }
    }
    return {
      id: jobId,
      status: "failed",
      required: true,
      reasons: [String(error instanceof Error ? error.message : error)],
    };
  } finally {
    clearInterval(heartbeat);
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
        const latest = conn.db.prepare("SELECT id FROM yahoo_generations ORDER BY rowid DESC LIMIT 1").get() as any;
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
