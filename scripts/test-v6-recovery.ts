import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { backup, restore, sweep } from "../src/storage/yahoo-maintenance.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { publishObject, readCaptureBody, readObjectByDigest } from "../src/storage/yahoo-objects.js";
import { buildWarehouse, checkWarehouse, queryWarehouse, runWorker } from "../src/quant/warehouse.js";
import { freezeInput } from "../src/storage/yahoo-input.js";

function publishFor(dbPath: string, root: string, capture: Parameters<typeof publishObject>[1]) {
  const previous = { ...process.env };
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
  process.env.YAHOO_STOCK_MCP_OBJECT_ROOT = root;
  try {
    return publishObject(root, capture);
  } finally {
    for (const key of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_OBJECT_ROOT"]) {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("temporary files have a grace period", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-recovery-"));
  try {
    const root = resolve(tmp, "root");
    mkdirSync(root);
    const dbPath = resolve(root, "a.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn);
    conn.close();
    const ref = publishFor(dbPath, dbPath + "-objects", { dataset: "quote", status: 200, bodyText: "{}" });
    const backupDir = resolve(tmp, "backup");
    const digest = await backup(root, backupDir);
    assert.ok(digest);
    const restored = resolve(tmp, "restored");
    await restore(backupDir, restored);
    assert.ok(existsSync(resolve(restored, "a.db")));
    const expiredOrphan = resolve(dbPath + "-objects", "objects", ref.digest + ".gz.tmp-abandoned");
    writeFileSync(expiredOrphan, "junk");
    assert.deepEqual(await sweep(root, Date.now()), []);
    utimesSync(expiredOrphan, 1, 1);
    const removed = await sweep(root, Date.now());
    assert.ok(removed.includes(expiredOrphan));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("backup_restores_consistent_sqlite_and_sweeps_only_expired_orphans", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-backup-"));
  try {
    const root = resolve(tmp, "root");
    const dbPath = resolve(root, "state.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn);
    conn.db.prepare("INSERT INTO instruments(symbol,name) VALUES ('AAPL','Apple')").run();
    const objects = dbPath + "-objects";
    const ref = publishFor(dbPath, objects, { dataset: "quote", status: 200, bodyText: "{}" });
    conn.db.prepare("INSERT INTO yahoo_objects VALUES (?,?,?,?, 't')").run(ref.digest, ref.bytes, ref.kind, objects);
    conn.close();
    const unused = publishFor(dbPath, objects, { dataset: "quote", status: 200, bodyText: "orphan" });
    const referenced = resolve(objects, "objects", ref.digest + ".gz");
    const orphan = resolve(objects, "objects", unused.digest + ".gz");
    utimesSync(referenced, 1, 1);
    const old = new Date(Date.now() - 48 * 3600 * 1000);
    utimesSync(orphan, old, old);
    const backupDir = resolve(tmp, "backup");
    const digest = await backup(root, backupDir);
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.ok(JSON.parse(readFileSync(resolve(backupDir, "manifest.json"), "utf8")).files.some((file: any) => file.path === "state.db"));
    const restored = resolve(tmp, "restored");
    await restore(backupDir, restored);
    const restoredConn = openDatabase(resolve(restored, "state.db"));
    assert.equal(restoredConn.db.prepare("SELECT name FROM instruments WHERE symbol='AAPL'").get().name, "Apple");
    restoredConn.close();
    const tampered = resolve(backupDir, "state.db-objects", "objects", ref.digest + ".gz");
    writeFileSync(tampered, "changed!");
    await assert.rejects(restore(backupDir, resolve(tmp, "restored-2")), /size mismatch|digest mismatch/);
    const removed = await sweep(root, Date.now());
    assert.equal(removed.includes(orphan), true);
    assert.equal(removed.includes(referenced), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

async function archive(tmp: string, external: boolean) {
  const root = resolve(tmp, "source", "db");
  const dbPath = resolve(root, "prices.sqlite");
  const objects = external ? resolve(tmp, "source", "external") : dbPath + "-objects";
  const capture = {
    id: "c", taskKey: "t", dataset: "chart", scopeKey: "symbol:AAPL", variant: "history:1d",
    method: "GET" as const, host: "query1.finance.yahoo.com", path: "/chart", query: { interval: "1d" },
    body: null, fetchedAt: "2026-12-23T00:00:00Z", status: 200, contentType: "application/json",
    bodyText: JSON.stringify({ chart: { result: [{ meta: { symbol: "AAPL", currency: "USD" }, timestamp: [1704153600],
      indicators: { quote: [{ open: [10], high: [12], low: [9], close: [11], volume: [100] }] } }] } }),
    byteLength: 0, digest: "", redactedPaths: [], leaves: [], dynamic: false, error: null,
  };
  capture.byteLength = Buffer.byteLength(capture.bodyText);
  capture.digest = createHash("sha256").update(capture.bodyText).digest("hex");
  const conn = openDatabase(dbPath);
  const db = conn.db;
  try {
    applySqliteMigrations(conn);
    const ref = publishFor(dbPath, objects, capture);
    db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('r','{}','test','success','t','t')`);
    db.prepare("INSERT INTO yahoo_objects VALUES (?,?,?,?, 't')").run(ref.digest, ref.bytes, ref.kind, objects);
    db.prepare(`INSERT INTO yahoo_captures VALUES
      ('r','c','t','chart','symbol:AAPL','history:1d','GET','query1.finance.yahoo.com','/chart',
       '{"interval":"1d"}',NULL,?,200,'application/json',?,?,'','[]',0,NULL)`)
      .run(capture.fetchedAt, ref.bytes, ref.digest);
    db.prepare("INSERT INTO yahoo_capture_refs VALUES ('r','c',?,8,1,'t')").run(ref.digest);
    const input = freezeInput(db, ["r"]);
    return { root, dbPath, capture, input, file: resolve(objects, "objects", ref.digest + ".gz") };
  } finally {
    conn.close();
  }
}

for (const external of [false, true]) {
  test(`offline WAL and gzip replay after moving ${external ? "external" : "local"} source and backup`, async (t) => {
    const tmp = mkdtempSync(resolve(tmpdir(), "v6-replay-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const { root, dbPath, capture } = await archive(tmp, external);
    const writer = openDatabase(dbPath);
    const copy = resolve(tmp, "backup");
    try {
      writer.db.exec("PRAGMA wal_autocheckpoint=0; UPDATE yahoo_runs SET requests_used=17");
      await backup(root, copy);
      assert.deepEqual(await sweep(copy, Date.now() + 172800000), []);
    } finally {
      writer.close();
    }
    renameSync(resolve(tmp, "source"), resolve(tmp, "away"));
    const restored = resolve(tmp, "new");
    await restore(copy, restored);
    renameSync(copy, resolve(tmp, "away-backup"));
    const conn = openDatabase(resolve(restored, "prices.sqlite"));
    try {
      assert.equal(conn.db.prepare("SELECT requests_used FROM yahoo_runs").get().requests_used, 17);
      assert.equal((await readCaptureBody(conn.db, "r", "c")).toString(), capture.bodyText);
      assert.equal((await readObjectByDigest(conn.db, capture.digest)).toString(), capture.bodyText);
    } finally {
      conn.close();
    }
  });
}

test("backup refuses corrupted external objects and preserves the existing empty destination", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-broken-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, file } = await archive(tmp, true);
  writeFileSync(file, "truncated");
  const target = resolve(tmp, "copy");
  mkdirSync(target);
  await assert.rejects(backup(root, target), /CORRUPT|DIGEST/);
  assert.ok(existsSync(target));
  assert.ok(!existsSync(resolve(target, "manifest.json")));
});

test("sweep respects frozen inputs with no live capture and avoids untracked roots", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-sweep-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath, file } = await archive(tmp, false);
  const conn = openDatabase(dbPath);
  conn.db.exec("DELETE FROM yahoo_capture_refs");
  conn.close();
  utimesSync(file, 1, 1);
  assert.deepEqual(await sweep(root, Date.now()), []);
  assert.deepEqual(await sweep(dbPath + "-objects", Date.now()), []);
  assert.ok(existsSync(file));
});

async function warehouseArchive(t: TestContext, external: boolean) {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-parquet-"));
  const previous = { ...process.env };
  t.after(() => {
    for (const key of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_WAREHOUSE_ROOT"]) {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(tmp, { recursive: true, force: true });
  });
  const { root, dbPath, input } = await archive(tmp, external);
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;
  if (external) process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT = resolve(tmp, "source", "warehouse");
  else delete process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT;
  return { tmp, root, dbPath, input };
}

test("external warehouse generations replay and rebuild from relocated frozen inputs", async (t) => {
  const { tmp, root, input } = await warehouseArchive(t, true);
  if (process.env.REQUIRE_WAREHOUSE_TESTS !== "1" && !(await checkWarehouse())) return t.skip("optional warehouse runtime unavailable");
  const built = await buildWarehouse(input.id, "first");
  assert.equal(built.status, "complete", built.reasons.join(" "));
  const copy = resolve(tmp, "copy");
  await backup(root, copy);
  const gen = resolve(tmp, "source", "warehouse", "generations", built.id);
  const manifest = JSON.parse(readFileSync(resolve(gen, "manifest.json"), "utf8"));
  assert.ok(manifest.partitions.length);
  writeFileSync(resolve(gen, manifest.partitions[0].relativePath), "broken");
  const rejected = resolve(tmp, "broken");
  await assert.rejects(backup(root, rejected), /size|digest|partition/i);
  assert.ok(!existsSync(rejected));
  renameSync(resolve(tmp, "source"), resolve(tmp, "away"));
  const restored = resolve(tmp, "restored");
  await restore(copy, restored);
  renameSync(copy, resolve(tmp, "away-copy"));
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = resolve(restored, "prices.sqlite");
  delete process.env.YAHOO_STOCK_MCP_WAREHOUSE_ROOT;
  const query = { market: "US", query: "daily", fromMs: 0, toMs: 9_999_999_999_999, asOfMs: Date.parse("2026-12-24T00:00:00Z") };
  const result = await queryWarehouse(built.id, query);
  assert.equal((result.rows as any[])[0].close, 11);
  const rebuilt = await buildWarehouse(input.id, "second");
  assert.equal(rebuilt.status, "complete", rebuilt.reasons.join(" "));
  assert.deepEqual((await queryWarehouse(rebuilt.id, query)).rows, result.rows);
});

test("a warehouse job interrupted after rename can retry its original ID after offline restore", async (t) => {
  const { tmp, root, dbPath, input } = await warehouseArchive(t, false);
  if (process.env.REQUIRE_WAREHOUSE_TESTS !== "1" && !(await checkWarehouse())) return t.skip("optional warehouse runtime unavailable");
  const parent = await buildWarehouse(input.id, "published");
  assert.equal(parent.status, "complete", parent.reasons.join(" "));

  // Stop after the real worker's partitions move into generations, before SQLite publication.
  const job = "interrupted";
  const source = openDatabase(dbPath);
  try {
    source.db.prepare("INSERT INTO yahoo_generation_jobs VALUES (?,?,'staging',CURRENT_TIMESTAMP)").run(job, input.id);
  } finally {
    source.close();
  }
  const worker = await runWorker("build", job, input.id, { parentId: parent.id });
  const generation = resolve(dbPath + "-warehouse", "generations", job);
  const staged = worker.data?.stagingRoot;
  assert.ok(typeof staged === "string");
  renameSync(staged, generation);
  const copy = resolve(tmp, "backup");
  await backup(root, copy);
  assert.ok(existsSync(resolve(generation, "manifest.json")));
  assert.ok(!existsSync(resolve(copy, "prices.sqlite-warehouse", "generations", job)));
  renameSync(root, resolve(tmp, "away"));
  const restored = resolve(tmp, "restored");
  await restore(copy, restored);
  renameSync(copy, resolve(tmp, "away-backup"));
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = resolve(restored, "prices.sqlite");
  const query = { query: "daily", market: "US", asOfMs: Date.parse("2026-12-24T00:00:00Z") };
  const original = await queryWarehouse(parent.id, query);
  assert.equal((original.rows as any[])[0].close, 11);
  const retry = await buildWarehouse(input.id, job);
  assert.equal(retry.status, "complete", retry.reasons.join(" "));
  assert.equal(retry.id, job);
  assert.deepEqual((await queryWarehouse(job, query)).rows, original.rows);
});

test("sweep spares an active warehouse writer and only removes its abandoned staging files", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-gc-job-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath, input } = await archive(tmp, false);
  const conn = openDatabase(dbPath);
  t.after(() => conn.close());
  const staging = resolve(dbPath + "-warehouse", ".staging", "writer");
  mkdirSync(staging, { recursive: true });
  const pending = resolve(staging, "part.parquet");
  writeFileSync(pending, "pending");
  utimesSync(pending, 1, 1);
  conn.db.prepare("INSERT INTO yahoo_generation_jobs VALUES ('writer',?,'staging','t')").run(input.id);
  assert.deepEqual(await sweep(root, Date.now()), []);
  conn.db.exec("UPDATE yahoo_generation_jobs SET state='failed'");
  assert.deepEqual(await sweep(root, Date.now()), [pending]);
});

test("an expired generation lease allows unrelated orphan GC while preserving recoverable work", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-gc-lease-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath, input, file, capture } = await archive(tmp, false);
  const objects = dbPath + "-objects";
  const unused = publishFor(dbPath, objects, { ...capture, bodyText: "orphan" });
  const orphan = resolve(objects, "objects", unused.digest + ".gz");
  const staging = resolve(dbPath + "-warehouse", ".staging", "attempt");
  mkdirSync(staging, { recursive: true });
  const pending = resolve(staging, "part.parquet");
  writeFileSync(pending, "pending");
  for (const path of [orphan, file, pending]) utimesSync(path, 1, 1);

  const conn = openDatabase(dbPath);
  try {
    const db = conn.db;
    db.prepare("INSERT INTO yahoo_generation_jobs VALUES ('job',?,'staging',CURRENT_TIMESTAMP)").run(input.id);
    // A new pre-lease worker has a grace period, then an explicit lease controls liveness.
    assert.deepEqual(await sweep(root, Date.now()), []);
    db.exec("UPDATE yahoo_generation_jobs SET created_at='2000-01-01T00:00:00Z'");
    db.prepare("INSERT INTO yahoo_generation_leases VALUES ('job','attempt',?)").run(Date.now() + 60_000);
    // Advancing the file-age cutoff must never override a live worker's lease.
    assert.deepEqual(await sweep(root, Date.now() + 172_800_000), []);
    db.exec("UPDATE yahoo_generation_leases SET expires_at_ms=1");
    assert.deepEqual(await sweep(root, Date.now()), [orphan]);
    assert.ok(!existsSync(orphan));
    assert.ok(existsSync(pending));
    assert.equal((await readCaptureBody(db, "r", "c")).toString(), capture.bodyText);
    assert.equal(db.prepare("SELECT digest FROM yahoo_input_objects WHERE input_id=?").get(input.id)?.digest, capture.digest);
    assert.equal(db.prepare("SELECT state FROM yahoo_generation_jobs WHERE job_id='job'").get()?.state, "staging");
  } finally {
    conn.close();
  }
});

test("backup rejects missing capture references instead of publishing unreplayable metadata", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-missing-ref-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath } = await archive(tmp, false);
  const conn = openDatabase(dbPath);
  conn.db.exec("DELETE FROM yahoo_capture_refs");
  conn.close();
  await assert.rejects(backup(root, resolve(tmp, "copy")), /missing.*ref/i);
});

test("sweep never mutates nested backup manifests or their files", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-nested-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root } = await archive(tmp, false);
  const extra = resolve(root, "objects");
  mkdirSync(extra);
  writeFileSync(resolve(extra, "b".repeat(64) + ".gz"), "history");
  const copy = resolve(tmp, "copies", "archive");
  await backup(root, copy);
  assert.deepEqual(await sweep(resolve(tmp, "copies"), Date.now() + 172800000), []);
  await restore(copy, resolve(tmp, "restored"));
});

test("reusing an expired orphan renews the grace period before its reference commits", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-reuse-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath, capture } = await archive(tmp, false);
  const objects = dbPath + "-objects";
  const pending = { ...capture, bodyText: '{"new":true}' };
  const ref = publishFor(dbPath, objects, pending);
  const path = resolve(objects, "objects", ref.digest + ".gz");
  utimesSync(path, 1, 1);
  publishFor(dbPath, objects, pending);
  assert.deepEqual(await sweep(root, Date.now()), []);
  assert.ok(existsSync(path));
});

test("an offline restore releases foreign readers and permits restart of interrupted warehouse builds", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-pins-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath, input } = await archive(tmp, false);
  const unpublished = resolve(dbPath + "-warehouse", "generations", "job");
  mkdirSync(unpublished, { recursive: true });
  writeFileSync(resolve(unpublished, "part.parquet"), "unpublished");
  mkdirSync(resolve(root, "other", "generations", "job"), { recursive: true });
  writeFileSync(resolve(root, "other", "generations", "job", "notes"), "keep");
  const conn = openDatabase(dbPath);
  try {
    conn.db.prepare("INSERT INTO yahoo_generations VALUES ('old',?,NULL,1,'v','t')").run(input.id);
    conn.db.exec("INSERT INTO yahoo_generation_readers VALUES ('reader','old','t',NULL)");
    conn.db.prepare("INSERT INTO yahoo_generations VALUES ('latest',?,'old',1,'v','u')").run(input.id);
    conn.db.prepare("INSERT INTO yahoo_generation_jobs VALUES ('job',?,'staging','t')").run(input.id);
    await backup(root, resolve(tmp, "copy"));
    const files = JSON.parse(readFileSync(resolve(tmp, "copy", "manifest.json"), "utf8")).files;
    assert.ok(!files.some((file: { path: string }) => file.path.startsWith("prices.sqlite-warehouse/generations/job/")));
    assert.ok(existsSync(resolve(unpublished, "part.parquet")));
    assert.equal(conn.db.prepare("SELECT released_at FROM yahoo_generation_readers WHERE reader_id='reader'").get().released_at, null);
    assert.equal(conn.db.prepare("SELECT state FROM yahoo_generation_jobs WHERE job_id='job'").get().state, "staging");
  } finally {
    conn.close();
  }
  await restore(resolve(tmp, "copy"), resolve(tmp, "new"));
  assert.equal(readFileSync(resolve(tmp, "new", "other", "generations", "job", "notes"), "utf8"), "keep");
  const restored = openDatabase(resolve(tmp, "new", "prices.sqlite"));
  try {
    assert.equal(restored.db.prepare("SELECT COUNT(*) n FROM yahoo_generations").get().n, 2);
    assert.equal(restored.db.prepare("SELECT COUNT(*) n FROM yahoo_generation_readers WHERE released_at IS NULL").get().n, 0);
    assert.equal(restored.db.prepare("SELECT state FROM yahoo_generation_jobs WHERE job_id='job'").get().state, "failed");
  } finally {
    restored.close();
  }
});

test("legacy backup with an unpublished generation frees only the interrupted job path", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-legacy-job-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath, input } = await archive(tmp, false);
  const conn = openDatabase(dbPath);
  try {
    conn.db.prepare("INSERT INTO yahoo_generation_jobs VALUES ('orphan',?,'staging','t')").run(input.id);
  } finally {
    conn.close();
  }
  const copy = resolve(tmp, "copy");
  await backup(root, copy);
  // Reproduce v1's loose-file entries independently of the current backup filter.
  const index = resolve(copy, "manifest.json");
  const manifest: { digest: string; files: { path: string; bytes: number; digest: string }[] } =
    JSON.parse(readFileSync(index, "utf8"));
  const relative = "prices.sqlite-warehouse/generations/orphan";
  const path = relative + "/part.parquet";
  const bytes = Buffer.from("unpublished");
  for (const dir of [relative, relative + "-other"]) {
    mkdirSync(resolve(copy, dir), { recursive: true });
    const file = dir + "/part.parquet";
    writeFileSync(resolve(copy, file), bytes);
    manifest.files.push({ path: file, bytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") });
  }
  const lines = manifest.files.sort((a, b) => a.path.localeCompare(b.path))
    .map(file => `${file.path}:${file.bytes}:${file.digest}`);
  manifest.digest = createHash("sha256").update(lines.join("\n")).digest("hex");
  writeFileSync(index, JSON.stringify(manifest));
  const restored = resolve(tmp, "restored");
  await restore(copy, restored);
  assert.ok(!existsSync(resolve(restored, relative)));
  assert.deepEqual(readFileSync(resolve(restored, relative + "-other", "part.parquet")), bytes);
  assert.deepEqual(readFileSync(resolve(copy, path)), bytes);
  writeFileSync(resolve(copy, path), "corrupt");
  await assert.rejects(restore(copy, resolve(tmp, "corrupt")), /mismatch/);
});

test("backup rejects a target routed back into the source by a directory symlink", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-alias-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root } = await archive(tmp, false);
  symlinkSync(root, resolve(tmp, "alias"), "dir");
  await assert.rejects(backup(root, resolve(tmp, "alias", "target")), /outside/);
  assert.ok(!existsSync(resolve(root, "target")));
});

test("a broken SQLite header cannot silently turn a library into a loose-file backup", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-header-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath } = await archive(tmp, false);
  writeFileSync(dbPath, "broken");
  await assert.rejects(backup(root, resolve(tmp, "copy")), /SQLite/);
  assert.ok(!existsSync(resolve(tmp, "copy")));
});

test("sweeping a different library cannot collect another database's external objects", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-gc-external-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { dbPath, file, capture } = await archive(tmp, true);
  const other = resolve(tmp, "source", "external");
  const neighbor = openDatabase(resolve(other, "neighbor.sqlite"));
  try {
    applySqliteMigrations(neighbor);
  } finally {
    neighbor.close();
  }
  utimesSync(file, 1, 1);
  const removed = await sweep(other, Date.now());
  const owner = openDatabase(dbPath);
  try {
    assert.equal((await readCaptureBody(owner.db, "r", "c")).toString(), capture.bodyText);
    assert.deepEqual(removed, []);
  } finally {
    owner.close();
  }
});

test("a default-looking directory and a local database do not prove ownership", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-gc-unowned-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const db = openDatabase(resolve(tmp, "state.db"));
  applySqliteMigrations(db);
  db.close();
  const objects = db.path + "-objects";
  const dir = resolve(objects, "objects");
  mkdirSync(dir, { recursive: true });
  for (const suffix of [".gz", ".gz.tmp-abandoned"]) {
    const file = resolve(dir, "b".repeat(64) + suffix);
    writeFileSync(file, "unknown owner");
    utimesSync(file, 1, 1);
  }
  const loose = resolve(tmp, "notes.tmp");
  writeFileSync(loose, "keep");
  utimesSync(loose, 1, 1);
  assert.deepEqual(await sweep(tmp, Date.now()), []);
});

test("sweep checks the library ID even when the database path is reused", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-gc-replaced-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath, file, capture } = await archive(tmp, false);
  const original = resolve(tmp, "original.sqlite");
  renameSync(dbPath, original);
  const replacement = openDatabase(dbPath);
  applySqliteMigrations(replacement);
  replacement.close();
  assert.throws(() => publishFor(dbPath, dbPath + "-objects", capture), /owner|library/);
  utimesSync(file, 1, 1);
  assert.deepEqual(await sweep(root, Date.now()), []);
  const owner = openDatabase(original);
  try {
    assert.equal((await readCaptureBody(owner.db, "r", "c")).toString(), capture.bodyText);
  } finally {
    owner.close();
  }
});

test("two libraries cannot silently publish into the same managed object directory", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-gc-shared-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { dbPath, capture } = await archive(tmp, false);
  const other = openDatabase(resolve(tmp, "other.sqlite"));
  applySqliteMigrations(other);
  other.close();
  assert.throws(() => publishFor(other.path, dbPath + "-objects", capture), /owner|library/);
});

test("restoring through a parent alias binds GC to the restored database", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-gc-restore-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, capture } = await archive(tmp, true);
  const copy = resolve(tmp, "copy");
  await backup(root, copy);
  const alias = resolve(tmp, "alias");
  symlinkSync(tmp, alias, "dir");
  const restored = resolve(alias, "restored");
  await restore(copy, restored);
  const dbPath = resolve(restored, "prices.sqlite");
  const orphan = publishFor(dbPath, dbPath + "-objects", { ...capture, bodyText: "orphan" });
  const file = resolve(tmp, "restored", "prices.sqlite-objects", "objects", orphan.digest + ".gz");
  utimesSync(file, 1, 1);
  assert.deepEqual(await sweep(restored, Date.now()), [file]);
  const db = openDatabase(dbPath);
  try {
    assert.equal((await readCaptureBody(db.db, "r", "c")).toString(), capture.bodyText);
  } finally {
    db.close();
  }
});

test("sweep respects the library ID even if the physical database did not change", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-gc-id-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath, capture } = await archive(tmp, false);
  const ref = publishFor(dbPath, dbPath + "-objects", { ...capture, bodyText: "unreferenced" });
  const path = resolve(dbPath + "-objects", "objects", ref.digest + ".gz");
  utimesSync(path, 1, 1);
  const conn = openDatabase(dbPath);
  try {
    conn.db.exec("UPDATE yahoo_library SET library_id='foreign'");
    assert.deepEqual(await sweep(root, Date.now()), []);
    assert.ok(existsSync(path));
  } finally {
    conn.close();
  }
});

test("sweep uses the failed warehouse attempt owner when the job has a lease", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v6-gc-attempt-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { root, dbPath, input } = await archive(tmp, false);
  const conn = openDatabase(dbPath);
  try {
    conn.db.prepare("INSERT INTO yahoo_generation_jobs VALUES ('job',?,'failed','t')").run(input.id);
    conn.db.exec(`CREATE TABLE IF NOT EXISTS yahoo_generation_leases (
      job_id TEXT PRIMARY KEY, owner TEXT UNIQUE, expires_at_ms INTEGER);
      INSERT INTO yahoo_generation_leases(job_id,owner,expires_at_ms) VALUES ('job','attempt-owner',1)`);
  } finally {
    conn.close();
  }
  const paths = ["job", "attempt-owner"].map(id => {
    const dir = resolve(dbPath + "-warehouse", ".staging", id);
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, "part.parquet");
    writeFileSync(path, "old");
    utimesSync(path, 1, 1);
    return path;
  });
  assert.deepEqual(await sweep(root, Date.now()), [paths[1]]);
  assert.ok(existsSync(paths[0]));
});
