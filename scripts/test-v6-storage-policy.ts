import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { storageChecks } from "./yahoo-v6-storage.js";
import { verifyV6 } from "./verify-yahoo-v6.js";

const split = ["--space-policy", "split"];
const body = '{"price":42}';
const digest = createHash("sha256").update(body).digest("hex");

function fixture(t: TestContext, version = 7) {
  const dir = mkdtempSync(join(tmpdir(), "v6-storage-"));
  const source = join(dir, "snapshot.sqlite");
  const target = join(dir, "import");
  const db = join(target, basename(source));
  const conn = openDatabase(source);
  t.after(() => {
    if (conn.db.isOpen) conn.close();
    rmSync(dir, { recursive: true, force: true });
  });
  applySqliteMigrations(conn, loadSqliteMigrations().slice(0, version));
  if (version === 7) {
    conn.db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('r','{}','test','success','2026-01-01','2026-01-01');
      CREATE INDEX unrelated_name ON yahoo_captures(scope_key);
      INSERT INTO yahoo_captures(run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,
        fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json)
      SELECT 'r',value,value,'quote','A','q','GET','fixture','/','{}','2026-01-01',200,
        'application/json',${body.length},'${digest}','${body}','[]' FROM json_each('["one","two"]');
      INSERT INTO yahoo_leaves SELECT 'r',id,task_key,dataset,scope_key,variant,'/price','number','42'
        FROM yahoo_captures;`);
  }
  const args = ["--source", source, "--target", target];
  const audit = (...extra: string[]) => verifyV6([...split, "--db", db, ...extra]);
  return { dir, source, target, db, conn, args, audit };
}

function pages(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM pragma_module_list WHERE name='dbstat'").get()) return null;
    const owners = db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name GLOB 'yahoo_*' AND rootpage>0").all();
    const sizes = db.prepare("SELECT sum(pgsize) AS bytes FROM dbstat WHERE name=?");
    return owners.reduce((sum, row) => sum + Number(sizes.get(row.name)!.bytes), 0);
  } finally {
    db.close();
  }
}

test("mixed business data changes the legacy ratio but split measures only Yahoo pages and unique gzip bytes", async t => {
  const { source, target, db, conn, args } = fixture(t);
  conn.close();
  const legacy = await verifyV6(["--source", source, "--target", target + "-legacy"]);
  assert.equal(legacy.exitCode, 1);
  assert.equal(legacy.results.space, "failed");
  const plain = await verifyV6([...args, ...split]);
  assert.equal(plain.exitCode, 0, plain.gaps.join("\n"));
  assert.equal(plain.results.space, "failed");
  assert.equal(plain.results.projectedBars, "unverified");
  const original = pages(source);
  const metadata = pages(db);
  const bytes = statSync(join(db + "-objects", "objects", digest + ".gz")).size;
  const storage = plain.results.storage as any;
  assert.equal(storage.fidelity.status, "complete");
  assert.equal(storage.compression.required, false);
  assert.equal(storage.compression.baseline.yahooBytes, original);
  assert.equal(storage.compression.observed.metadataBytes, metadata);
  assert.equal(storage.compression.observed.objectBytes, bytes);
  assert.equal(storage.compression.observed.leaves, 2);
  if (original && metadata) {
    assert.equal(storage.compression.status, "measured");
    assert.equal(storage.compression.observed.ratio, (metadata + bytes) / original);
  } else {
    assert.equal(storage.compression.status, "unverified");
    assert.equal(storage.compression.observed.ratio, null);
  }
  assert.equal(storage.capacity.status, "not-configured");

  const mixed = openDatabase(source);
  mixed.db.exec(`CREATE TABLE ledger (amount INTEGER DEFAULT 10, data BLOB, net AS (amount+1) STORED);
    CREATE INDEX yahoo_misleading ON ledger(data);
    INSERT INTO ledger(data) VALUES(zeroblob(500000)),(zeroblob(500000))`);
  mixed.close();
  const result = await verifyV6([...split, "--source", source, "--target", target + "-mixed"]);
  assert.equal(result.exitCode, 0, result.gaps.join("\n"));
  const report = result.results.storage as any;
  assert.equal(report.fidelity.business.observed.rows, 2);
  assert.equal(report.fidelity.business.observed.columns, storage.fidelity.business.observed.columns + 3);
  assert.equal(report.compression.baseline.yahooBytes, original);
  assert.equal(report.compression.observed.metadataBytes, pages(join(target + "-mixed", basename(source))));
  assert.ok(Number(result.results.storedBytes) > Number(plain.results.storedBytes) + 1_000_000);
  const ratio = (r: typeof plain) => Number(r.results.storedBytes) / Number(r.results.baselineBytes);
  assert.notEqual(ratio(result), ratio(plain));
});

test("equal row totals and distinct sets cannot hide changed multiplicities in a business table", async t => {
  const { conn, args } = fixture(t);
  conn.db.exec(`CREATE TABLE "odd""table" (v COLLATE NOCASE);
    INSERT INTO "odd""table" VALUES('A'),('A'),('a');
    CREATE TRIGGER change_one AFTER UPDATE OF body_text ON yahoo_captures WHEN NEW.id='one'
      BEGIN UPDATE "odd""table" SET v='a' WHERE rowid=2; END;`);
  conn.close();
  const result = await verifyV6([...split, ...args, "--max-bytes", "1"]);
  assert.equal(result.results.archive, "complete");
  assert.equal(result.exitCode, 1);
  assert.equal((result.results.storage as any).fidelity.business.status, "failed");
  assert.match(result.gaps.join(" "), /odd"table/);
  const { fidelity, capacity } = result.results.storage as any;
  assert.equal(capacity.archive.status, "failed");
  assert.doesNotMatch(fidelity.reason, /--max-bytes/);
});

test("a pre-Yahoo source has verifiable business rows and no compression baseline, and fails archive acceptance", async t => {
  const { conn, args } = fixture(t, 1);
  conn.db.exec("INSERT INTO instruments(id,symbol) VALUES(1,'A')");
  conn.close();
  const result = await verifyV6([...split, ...args]);
  assert.equal(result.exitCode, 1);
  const storage = result.results.storage as any;
  assert.equal(storage.fidelity.business.status, "complete");
  assert.equal(storage.fidelity.business.baseline.tables, 24);
  assert.equal(storage.fidelity.business.observed.rows, 1);
  assert.equal(storage.fidelity.status, "failed");
  assert.equal(storage.compression.status, "not-applicable");
  assert.equal(storage.compression.observed.ratio, null);
});

test("unavailable dbstat never falls back to whole database sizes or suppresses other checks", async t => {
  const { conn, args } = fixture(t);
  // A real schema object shadows the eponymous table-valued function.
  conn.db.exec("CREATE TABLE dbstat(name,pgsize); INSERT INTO dbstat VALUES ('yahoo_runs',123)");
  conn.close();
  const result = await verifyV6([...split, ...args]);
  assert.equal(result.exitCode, 0, result.gaps.join("\n"));
  const storage = result.results.storage as any;
  assert.equal(storage.fidelity.status, "complete");
  assert.equal(storage.compression.status, "unverified");
  assert.match(storage.compression.reason, /dbstat/);
  assert.equal(storage.compression.observed.ratio, null);
});

test("a WAL-only source is compared from the same snapshot, with no writes to its files", async t => {
  const { conn, source, args } = fixture(t);
  conn.db.exec("INSERT INTO instruments(id,symbol) VALUES(1,'A')");
  const before = [source, source + "-wal"].map(path => readFileSync(path));
  assert.ok(before[1].length);
  const result = await verifyV6([...split, ...args]);
  assert.equal(result.exitCode, 0, result.gaps.join("\n"));
  assert.equal((result.results.storage as any).fidelity.business.observed.rows, 1);
  assert.deepEqual([source, source + "-wal"].map(path => readFileSync(path)), before);
});

test("changed source invalidates the split verdict even after a consistent copy", async t => {
  const { conn, args, source } = fixture(t);
  conn.close();
  const pending = verifyV6([...split, ...args]);
  const writer = openDatabase(source);
  writer.db.exec("INSERT INTO instruments(id,symbol) VALUES(1,'new')");
  writer.close();
  const result = await pending;
  assert.equal(result.exitCode, 1);
  assert.match(result.gaps.join(" "), /source.*changed/i);
  assert.notEqual(result.results.archive, "complete");
});

test("absolute limits count WAL, compressed objects once and staging within the warehouse", async t => {
  const { args, db, conn, audit, dir } = fixture(t);
  conn.close();
  await verifyV6([...split, ...args]);
  const writer = openDatabase(db);
  t.after(() => writer.close());
  writer.db.exec("INSERT INTO instruments(id,symbol) VALUES(1,'new')");
  const wal = statSync(db + "-wal").size;
  assert.ok(wal > 0);
  const archive = statSync(db).size + wal + statSync(join(db + "-objects", "objects", digest + ".gz")).size;
  const warehouse = db + "-warehouse";
  mkdirSync(join(warehouse, ".staging"), { recursive: true });
  writeFileSync(join(warehouse, ".staging", "temp"), "123");
  writeFileSync(join(warehouse, "complete"), "4567");
  const output = join(dir, "report.json");
  const exact = await audit("--max-bytes", String(archive), "--max-total-bytes", String(archive + 7), "--output", output);
  assert.equal(exact.exitCode, 0, exact.gaps.join("\n"));
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), exact);
  assert.equal(exact.results.space, "unverified");
  assert.equal(exact.results.stagingBytes, 3);
  assert.equal(exact.results.warehouseBytes, 7);
  assert.equal(exact.results.totalWithWarehouseBytes, archive + 7);
  const storage = exact.results.storage as any;
  assert.equal(storage.fidelity.business.status, "unverified");
  assert.equal(storage.compression.status, "unverified");
  assert.equal(storage.capacity.status, "complete");
  assert.equal(storage.capacity.archive.observed, archive);
  assert.equal(storage.capacity.total.threshold, archive + 7);
  for (const [flag, limit] of [["--max-total-bytes", archive + 6], ["--max-bytes", archive - 1]] as const) {
    const over = await audit(flag, String(limit));
    assert.equal(over.exitCode, 1);
    assert.equal((over.results.storage as any).capacity.status, "failed");
    assert.match(over.gaps.join(" "), new RegExp(flag));
  }
  symlinkSync(join(warehouse, "complete"), join(warehouse, "link"));
  const unknown = await audit("--max-total-bytes", "999999999");
  assert.equal(unknown.exitCode, 1);
  assert.equal(unknown.results.totalWithWarehouseBytes, null);
  assert.equal((unknown.results.storage as any).capacity.total.status, "unverified");
});

test("a damaged archive, foreign key violation or absent object cannot pass on size alone", async t => {
  const { args, db, conn, audit } = fixture(t);
  conn.close();
  await verifyV6([...split, ...args]);
  const edit = new DatabaseSync(db);
  edit.exec(`PRAGMA foreign_keys=OFF; CREATE TABLE broken(id REFERENCES instruments(id)); INSERT INTO broken VALUES(999)`);
  edit.close();
  const broken = await audit();
  assert.equal(broken.exitCode, 1);
  assert.match(broken.gaps.join(" "), /foreign key/i);
  const fix = new DatabaseSync(db);
  fix.exec("DROP TABLE broken");
  fix.close();
  const path = join(db + "-objects", "objects", digest + ".gz");
  writeFileSync(path, "corrupt");
  const corrupt = await audit();
  assert.equal(corrupt.exitCode, 1);
  assert.equal(corrupt.results.corruptObjects, 1);
  assert.equal((corrupt.results.storage as any).fidelity.status, "failed");
  rmSync(path);
  const missing = await audit("--max-bytes", "999999999");
  assert.equal(missing.exitCode, 1);
  assert.equal((missing.results.storage as any).capacity.archive.status, "unverified");
});

test("ambiguous policies and invalid limits fail before import or network I/O", async t => {
  const { conn, args, target } = fixture(t);
  conn.close();
  for (const flags of [
    ["--space-policy", "typo"], [...split, "--live"], [...split, "--baseline-bytes", "1"],
    [...split, "--max-total-bytes"], [...split, "--max-total-bytes", "0"], [...split, "--max-total-bytes", "1.1"],
    [...split, "--max-total-bytes", "9007199254740992"], [...split, "--max-bytes", "1000000", "--max-bytes", "1"],
  ]) {
    const result = await verifyV6([...args, ...flags]);
    assert.equal(result.exitCode, 1);
    assert.equal(existsSync(target), false, flags.join(" "));
  }
});

test("source sidecars are protected even through path aliases and malformed imports stop verification", async t => {
  const { conn, source, dir, target, args } = fixture(t);
  conn.close();
  const alias = join(dir, "alias");
  symlinkSync(source, alias);
  for (const flags of [split, []]) {
    const unsafe = await verifyV6([...flags, "--source", alias, "--target", source + "-wal"]);
    assert.equal(unsafe.exitCode, 1);
    assert.equal(existsSync(source + "-wal"), false);
  }
  writeFileSync(source + "-wal", "bad");
  const bad = await verifyV6([...split, ...args]);
  assert.equal(bad.exitCode, 1);
  assert.match(bad.gaps.join(" "), /WAL/i);
  assert.equal(bad.results.archive, undefined);
  assert.equal(existsSync(target), false);
});

test("split and absolute limits preserve packed replay of the verified database", async t => {
  const { conn, args } = fixture(t);
  conn.close();
  const result = await verifyV6([...split, ...args, "--packed", "--max-bytes", "999999999"]);
  assert.equal(result.exitCode, 0, result.gaps.join("\n"));
  assert.equal(result.results.packed, "complete");
});

test("a non-directory warehouse cannot satisfy an explicit total limit even under the default policy", async t => {
  const { conn, args, db, audit } = fixture(t);
  conn.close();
  await verifyV6([...args, ...split]);
  writeFileSync(db + "-warehouse", "not a warehouse");
  assert.equal((await audit("--max-bytes", "999999999")).exitCode, 0);
  for (const flags of [[], split]) {
    const result = await verifyV6([...flags, "--db", db, "--max-total-bytes", "999999999"]);
    assert.equal(result.exitCode, 1);
    assert.match(result.gaps.join(" "), /warehouse/i);
  }
});

test("offline verification refuses a truncated target WAL and does not follow a linked sidecar", async t => {
  const { conn, args, db, dir, audit } = fixture(t);
  conn.close();
  await verifyV6([...args, ...split]);
  writeFileSync(db + "-wal", "bad");
  const result = await audit("--max-bytes", "999999999");
  assert.equal(result.exitCode, 1);
  assert.match(result.gaps.join(" "), /WAL/i);
  rmSync(db + "-wal", { force: true });
  const outside = join(dir, "keep");
  writeFileSync(outside, "untouched");
  symlinkSync(outside, db + "-wal");
  assert.equal((await audit()).exitCode, 1);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
});

test("split rejects a valid gzip file bound to another library", async t => {
  const { conn, args, db, audit } = fixture(t);
  conn.close();
  await verifyV6([...split, ...args]);
  const marker = join(db + "-objects", "objects", ".yahoo-owner.json");
  const owner = JSON.parse(readFileSync(marker, "utf8"));
  writeFileSync(marker, JSON.stringify({ ...owner, libraryId: "unrelated" }));
  const result = await audit();
  assert.equal(result.exitCode, 1);
  assert.equal(result.results.archive, "failed");
});

test("verification compares capture identity against the source even when target references still agree", async t => {
  const { conn, args } = fixture(t);
  conn.db.exec(`CREATE TRIGGER mislabel AFTER UPDATE OF body_text ON yahoo_captures
    BEGIN UPDATE yahoo_captures SET dataset='chart' WHERE id=NEW.id; END;`);
  conn.close();
  const result = await verifyV6([...split, ...args]);
  assert.equal(result.exitCode, 1);
  assert.match(result.gaps.join(" "), /source.*capture/i);
});

test("a directory argument cannot redirect the report to a linked database's SQLite sidecar", async t => {
  const { conn, args, db, dir } = fixture(t);
  conn.close();
  await verifyV6([...split, ...args]);
  const folder = join(dir, "alias");
  mkdirSync(folder);
  symlinkSync(db, join(folder, "snapshot.db"));
  const result = await verifyV6([...split, "--db", folder, "--output", db + "-journal"]);
  assert.equal(result.exitCode, 1);
  assert.equal(existsSync(db + "-journal"), false);
});

test("unchanged rows cannot hide changed column defaults or generated expressions", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`ATTACH ':memory:' AS original;
      CREATE TABLE original.defaults (v INTEGER DEFAULT 1);
      CREATE TABLE main.defaults (v INTEGER DEFAULT 2);
      CREATE TABLE original.generated (v INTEGER, g AS (v*2) STORED);
      CREATE TABLE main.generated (v INTEGER, g AS (v+1) STORED);
      INSERT INTO original.generated VALUES(1);
      INSERT INTO main.generated VALUES(1);`);
    const { fidelity } = storageChecks(db, 0, { archive: "complete", objects: 0, objectBytes: 0, leaves: 0 }, []);
    assert.equal(fidelity.business.status, "failed");
    assert.match(fidelity.business.reason, /defaults/);
    assert.match(fidelity.business.reason, /generated/);
  } finally {
    db.close();
  }
});

test("provider upgrade verifies expected currency and period changes without masking changed values", async t => {
  const { source, db, conn, args } = fixture(t);
  conn.db.exec(`INSERT INTO earnings(instrument_id,report_year,report_month) VALUES (1,2025,12);
    INSERT INTO financial_statements(instrument_id,statement_type,period_type,period_end,field_name,value)
    VALUES(1,'INCOME','ANNUAL','2025-12-31','profit','123')`);
  conn.close();
  const result = await verifyV6([...split, ...args]);
  assert.equal(result.exitCode, 0, result.gaps.join("\n"));
  const target = new DatabaseSync(db);
  try {
    target.prepare("ATTACH DATABASE ? AS original").run(source);
    target.exec("UPDATE earnings SET period_type='QUARTERLY'; UPDATE financial_statements SET value='124'");
    const { fidelity } = storageChecks(target, 2, { archive: "complete", objects: 1, objectBytes: 0, leaves: 2 }, []);
    assert.equal(fidelity.business.status, "failed");
    assert.match(fidelity.business.reason, /earnings/);
    assert.match(fidelity.business.reason, /financial_statements/);
  } finally {
    target.close();
  }
});
