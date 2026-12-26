import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { readBody } from "../src/storage/yahoo-objects.js";
import { backup, restore } from "../src/storage/yahoo-maintenance.js";
import { importV5 } from "../src/storage/yahoo-import.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";

test("v5_roundtrip_with_wal", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-import-"));
  try {
    const src = resolve(tmp, "src.db");
    const dst = resolve(tmp, "dst");
    const legacy = openDatabase(src);
    applySqliteMigrations(legacy, loadSqliteMigrations().slice(0, 7));
    legacy.db.prepare(
      `INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('run','{}','test','success','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`
    ).run();
    const body = JSON.stringify({ quoteResponse: { result: [{ symbol: "AAPL" }] } });
    legacy.db.prepare(
      `INSERT INTO yahoo_captures
       (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,
        fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run("run", "c1", "task", "quote", "symbol:AAPL", "quote", "GET", "query1.finance.yahoo.com", "/v7/finance/quote", "{}", null,
      "2026-01-01T00:00:00Z", 200, "application/json", Buffer.byteLength(body), createHash("sha256").update(body).digest("hex"), body, "[]", 0, null);
    legacy.db.prepare(
      `INSERT INTO yahoo_leaves(run_id,capture_id,task_key,dataset,scope_key,variant,pointer,value_type,value_text)
       VALUES ('run','c1','task','quote','symbol:AAPL','quote','/quoteResponse/result/0/symbol','string','AAPL')`
    ).run();
    legacy.db.exec("PRAGMA wal_autocheckpoint = 0");
    const digest = () => createHash("sha256").update(readFileSync(src)).update(readFileSync(src + "-wal")).digest("hex");
    const before = digest();
    const dryTarget = resolve(tmp, "dry-target");
    const dry = await importV5(src, dryTarget, true);
    assert.equal(dry.captures, 1);
    assert.equal(existsSync(dryTarget), false);
    const report = await importV5(src, dst);
    assert.equal(report.sealed, true);
    assert.equal(report.captures, 1);
    assert.equal(report.leaves, 1);
    assert.ok(existsSync(resolve(dst, "src.db")));

    assert.equal(digest(), before);
    await backup(dst, resolve(tmp, "backup"));
    renameSync(dst, resolve(tmp, "moved"));
    await restore(resolve(tmp, "backup"), resolve(tmp, "restored"));
    const imported = openDatabase(resolve(tmp, "restored", "src.db"));
    try {
      assert.equal((await readBody(imported.db, "run", "c1")).toString(), body);
    } finally {
      imported.close();
    }

    const nonEmpty = resolve(tmp, "non-empty");
    mkdirSync(nonEmpty);
    writeFileSync(resolve(nonEmpty, "existing"), "x");
    await assert.rejects(importV5(src, nonEmpty));

    const corrupt = resolve(tmp, "corrupt.db");
    writeFileSync(corrupt, "not a database");
    await assert.rejects(importV5(corrupt, resolve(tmp, "corrupt-target")));
    legacy.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function legacyArchive(tmp: string, version = 7) {
  const conn = openDatabase(resolve(tmp, "old.sqlite"));
  applySqliteMigrations(conn, loadSqliteMigrations().slice(0, version));
  conn.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const body = '{"x":1.00}';
  conn.db.exec(`
    INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('r','{}','v5','partial','t','t');
    INSERT INTO yahoo_tasks(run_id,task_key,dataset,scope_key,variant,method,host,path,query_json,status)
      VALUES ('r','t','quote','US','v','GET','h','/','{}','paused');
  `);
  conn.db.prepare(`INSERT INTO yahoo_captures VALUES
    ('r','c','t','quote','US','v','GET','h','/','{}',NULL,'t',200,'application/json',?,?,?,'[]',0,NULL)`)
    .run(Buffer.byteLength(body), createHash("sha256").update(body).digest("hex"), body);
  conn.db.exec("INSERT INTO yahoo_leaves VALUES ('r','c','t','quote','US','v','/x','number','1.00')");
  return conn;
}

function offlineWalSnapshot(tmp: string) {
  const legacy = legacyArchive(tmp);
  const src = resolve(tmp, "snapshot.sqlite");
  try {
    copyFileSync(legacy.path, src);
    copyFileSync(legacy.path + "-wal", src + "-wal");
  } finally {
    legacy.close();
  }
  return src;
}

for (const dryRun of [true, false]) {
  test(`hard links cannot silently omit a committed WAL during ${dryRun ? "preview" : "import"}`, async (t) => {
    const tmp = mkdtempSync(resolve(tmpdir(), "v5-hardlink-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const src = offlineWalSnapshot(tmp);
    const alias = resolve(tmp, "alias.sqlite");
    const dst = resolve(tmp, "new");
    const before = readFileSync(src + "-wal");
    linkSync(src, alias);
    for (const path of [alias, src]) {
      await assert.rejects(importV5(path, dst, dryRun), /hard link.*snapshot/i);
      assert.equal(existsSync(dst), false);
    }
    assert.deepEqual(readFileSync(src + "-wal"), before);
  });
}

test("a file symlink imports the real WAL in both preview and sealed snapshots", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v5-link-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const src = offlineWalSnapshot(tmp);
  const alias = resolve(tmp, "alias.sqlite");
  symlinkSync(src, alias, "file");
  const dst = resolve(tmp, "new");
  const before = readFileSync(src + "-wal");
  const dry = await importV5(alias, dst, true);
  assert.deepEqual([dry.captures, dry.leaves, dry.sealed], [1, 1, false]);
  assert.equal(existsSync(dst), false);
  const report = await importV5(alias, dst);
  assert.deepEqual([report.captures, report.leaves, report.sealed], [1, 1, true]);
  const copy = openDatabase(resolve(dst, "alias.sqlite"));
  try {
    assert.equal((await readBody(copy.db, "r", "c")).toString(), '{"x":1.00}');
    assert.equal(copy.db.prepare("SELECT leaf_count FROM yahoo_capture_refs").get()?.leaf_count, 1);
  } finally {
    copy.close();
  }
  assert.deepEqual(readFileSync(src + "-wal"), before);
  const changed = resolve(tmp, "changed");
  const importing = importV5(alias, changed);
  truncateSync(src + "-wal", before.length - 1);
  await assert.rejects(importing, /source archive changed/);
  assert.equal(existsSync(changed), false);
  for (const dryRun of [true, false]) {
    await assert.rejects(importV5(alias, resolve(tmp, "torn"), dryRun), /WAL/);
  }
});

for (const [name, change] of [
  ["digest", "UPDATE yahoo_captures SET digest=lower(hex(zeroblob(32)))"],
  ["length", "UPDATE yahoo_captures SET byte_length=11"],
  ["leaf value", "UPDATE yahoo_leaves SET value_text='1'"],
  ["leaf pointer", "UPDATE yahoo_leaves SET pointer='/y'"],
  ["migration history", "DELETE FROM schema_migrations WHERE version LIKE '0003%'"],
]) {
  test(`import rejects inconsistent ${name} before publishing`, async (t) => {
    const tmp = mkdtempSync(resolve(tmpdir(), "v5-check-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const legacy = legacyArchive(tmp);
    legacy.db.exec(change);
    legacy.close();
    const dst = resolve(tmp, "new");
    await assert.rejects(importV5(legacy.path, dst), /digest|length|leaf|migration/i);
    assert.equal(existsSync(dst), false);
  });
}

test("0004 import preserves capture bodies, stripped discovery evidence and partial status", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v5-evidence-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const legacy = legacyArchive(tmp, 4);
  const digest = createHash("sha256").update("stripped").digest("hex");
  legacy.db.prepare(`INSERT INTO yahoo_captures VALUES
    ('r','script','s','discovery-asset','US','v','GET','h','/','{}',NULL,'t',200,'application/javascript',8,?,'','[]',0,NULL)`).run(digest);
  legacy.close();
  const dst = resolve(tmp, "new");
  const report = await importV5(legacy.path, dst);
  assert.equal(report.leaves, 1);
  const copy = openDatabase(resolve(dst, "old.sqlite"));
  try {
    assert.equal(copy.db.prepare("SELECT status FROM yahoo_runs").get().status, "partial");
    assert.equal(copy.db.prepare("SELECT status FROM yahoo_tasks").get().status, "unprobed");
    assert.equal(copy.db.prepare("SELECT digest FROM yahoo_captures WHERE id='script'").get().digest, digest);
    assert.equal((await readBody(copy.db, "r", "c")).toString(), '{"x":1.00}');
    assert.equal((await readBody(copy.db, "r", "script")).length, 0);
  } finally {
    copy.close();
  }
});

test("dry run checks migration checksums on a private copy", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v5-dry-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const legacy = legacyArchive(tmp);
  legacy.db.exec("UPDATE schema_migrations SET checksum='bad' WHERE version LIKE '0007%'");
  legacy.close();
  const dst = resolve(tmp, "new");
  await assert.rejects(importV5(legacy.path, dst, true), /checksum/);
  assert.equal(existsSync(dst), false);
});

test("imported historical runs cannot be claimed for execution", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v5-sealed-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const legacy = legacyArchive(tmp);
  legacy.close();
  const dst = resolve(tmp, "new");
  await importV5(legacy.path, dst);
  const copy = openDatabase(resolve(dst, "old.sqlite"));
  try {
    assert.throws(() => copy.db.exec("UPDATE yahoo_runs SET owner_pid=1,owner_token='new' WHERE id='r'"), /sealed/);
  } finally {
    copy.close();
  }
});

for (const damage of ["torn", "corrupt"]) {
  test(`import refuses a ${damage} WAL instead of silently losing the last committed change`, async (t) => {
    const tmp = mkdtempSync(resolve(tmpdir(), "v5-torn-wal-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const legacy = legacyArchive(tmp);
    legacy.db.exec("PRAGMA wal_checkpoint(TRUNCATE); UPDATE yahoo_runs SET bytes_used=123");
    const torn = resolve(tmp, "torn.db");
    copyFileSync(legacy.path, torn);
    copyFileSync(legacy.path + "-wal", torn + "-wal");
    legacy.close();
    if (damage === "torn") truncateSync(torn + "-wal", statSync(torn + "-wal").size - 1);
    else {
      const wal = readFileSync(torn + "-wal");
      wal[wal.length - 1] ^= 1;
      writeFileSync(torn + "-wal", wal);
    }
    const dst = resolve(tmp, "new");
    await assert.rejects(importV5(torn, dst), /WAL/);
    assert.ok(!existsSync(dst));
  });
}

test("a salt mismatch after a valid WAL commit cannot hide the last committed value", async (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v5-salt-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const legacy = legacyArchive(tmp);
  const src = resolve(tmp, "snapshot.sqlite");
  const walPath = src + "-wal";
  try {
    legacy.db.exec("PRAGMA wal_checkpoint(TRUNCATE); UPDATE yahoo_runs SET bytes_used=123");
    const second = statSync(legacy.path + "-wal").size;
    legacy.db.exec("UPDATE yahoo_runs SET bytes_used=456");
    copyFileSync(legacy.path, src);
    const wal = readFileSync(legacy.path + "-wal");
    assert.ok(wal.readUInt32BE(second + 4) > 0, "second frame commits the update");
    wal[second + 8] ^= 1;
    writeFileSync(walPath, wal);
  } finally {
    legacy.close();
  }
  const before = readFileSync(walPath);
  const dst = resolve(tmp, "import");
  for (const dry of [false, true]) {
    await assert.rejects(importV5(src, dst, dry), /WAL/);
    assert.equal(existsSync(dst), false);
    assert.deepEqual(readFileSync(walPath), before);
  }
});

for (const version of [1, 2, 3, 4, 5, 6, 7]) {
  test(`000${version} refuses in-place upgrade and imports ordinary data from the WAL offline`, async (t) => {
    const tmp = mkdtempSync(resolve(tmpdir(), "v5-business-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const conn = openDatabase(resolve(tmp, "old.sqlite"));
    try {
      applySqliteMigrations(conn, loadSqliteMigrations().slice(0, version));
      conn.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      conn.db.exec("INSERT INTO instruments(symbol,name) VALUES ('AAPL','Apple')");
      const before = conn.db.prepare("SELECT total_changes() AS n").get();
      assert.throws(() => applySqliteMigrations(conn), /cannot upgrade a v5 database in place/);
      assert.deepEqual(conn.db.prepare("SELECT total_changes() AS n").get(), before);
      assert.equal(conn.db.prepare("SELECT count(*) AS n FROM schema_migrations").get().n, version);
      if (version === 7) {
        assert.equal(conn.db.prepare("SELECT count(*) AS n FROM yahoo_leaves").get().n, 0);
        assert.equal(conn.db.prepare("SELECT count(*) AS n FROM yahoo_runs").get().n, 0);
      }
      const original = readFileSync(conn.path);
      const wal = readFileSync(conn.path + "-wal");
      const dst = resolve(tmp, "import");
      const dry = await importV5(conn.path, dst, true);
      assert.deepEqual([dry.captures, dry.leaves, dry.sealed], [0, 0, false]);
      assert.equal(existsSync(dst), false);
      assert.equal((await importV5(conn.path, dst)).sealed, true);
      assert.deepEqual(readFileSync(conn.path), original);
      assert.deepEqual(readFileSync(conn.path + "-wal"), wal);
      const copy = openDatabase(resolve(dst, "old.sqlite"));
      try {
        assert.deepEqual(applySqliteMigrations(copy), []);
        assert.equal(copy.db.prepare("SELECT name FROM instruments WHERE symbol='AAPL'").get().name, "Apple");
      } finally {
        copy.close();
      }
    } finally {
      conn.close();
    }
  });
}

for (const [name, version, change] of [
  ["empty history", 3, "DELETE FROM schema_migrations"],
  ["a gap", 3, "DELETE FROM schema_migrations WHERE version LIKE '0002%'"],
  ["a bad checksum", 3, "UPDATE schema_migrations SET checksum='bad' WHERE version LIKE '0003%'"],
  ["an unknown version", 3, "UPDATE schema_migrations SET version='0003_unknown' WHERE version LIKE '0003%'"],
  ["an already upgraded 0008 schema", 8, null],
] as const) {
  test(`offline import rejects ${name} before publishing`, async (t) => {
    const tmp = mkdtempSync(resolve(tmpdir(), "v5-history-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const conn = openDatabase(resolve(tmp, "old.sqlite"));
    try {
      applySqliteMigrations(conn, loadSqliteMigrations().slice(0, version));
      if (change) conn.db.exec(change);
    } finally {
      conn.close();
    }
    const dst = resolve(tmp, "new");
    for (const dryRun of [true, false]) {
      await assert.rejects(importV5(conn.path, dst, dryRun), /migration/i);
      assert.equal(existsSync(dst), false);
    }
  });
}

test("empty 0007 schema can finish bootstrap and reopen", (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v5-empty-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const conn = openDatabase(resolve(tmp, "empty.sqlite"));
  try {
    const migrations = loadSqliteMigrations();
    applySqliteMigrations(conn, migrations.slice(0, 7));
    assert.deepEqual(applySqliteMigrations(conn), migrations.slice(7).map(m => m.version));
    assert.deepEqual(applySqliteMigrations(conn), []);
  } finally {
    conn.close();
  }
});

test("an untracked business database is rejected before even creating migration history", (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v5-untracked-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const conn = openDatabase(resolve(tmp, "old.sqlite"));
  try {
    conn.db.exec("CREATE TABLE legacy(value TEXT); INSERT INTO legacy VALUES ('preserve')");
    assert.throws(() => applySqliteMigrations(conn), /cannot upgrade a v5 database in place/);
    assert.deepEqual(conn.db.prepare("SELECT name FROM sqlite_master").all().map(row => row.name), ["legacy"]);
  } finally {
    conn.close();
  }
});

test("a caller flag cannot authorize leaf retirement on the original archive", (t) => {
  const tmp = mkdtempSync(resolve(tmpdir(), "v5-bypass-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const conn = legacyArchive(tmp);
  try {
    assert.throws(() => Reflect.apply(applySqliteMigrations, undefined, [conn, undefined, { allowV5Upgrade: true }]),
      /cannot upgrade a v5 database in place/);
    assert.equal(conn.db.prepare("SELECT value_text FROM yahoo_leaves").get().value_text, "1.00");
  } finally {
    conn.close();
  }
});
