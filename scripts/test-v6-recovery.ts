import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { backup, restore, sweep } from "../src/storage/yahoo-maintenance.js";

test("reader_pins_manifest", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-recovery-"));
  try {
    const root = resolve(tmp, "root");
    mkdirSync(root);
    writeFileSync(resolve(root, "a.db"), "data");
    const backupDir = resolve(tmp, "backup");
    const digest = await backup(root, backupDir);
    assert.ok(digest);
    const restored = resolve(tmp, "restored");
    await restore(backupDir, restored);
    assert.ok(resolve(restored, "a.db"));
    const expiredOrphan = resolve(root, "x.tmp");
    writeFileSync(expiredOrphan, "junk");
    const removed = await sweep(root, Date.now());
    assert.ok(removed.includes(expiredOrphan));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("backup_restores_consistent_sqlite_and_sweeps_only_expired_orphans", async () => {
  const { openDatabase } = await import("../src/storage/database.js");
  const { applySqliteMigrations, loadSqliteMigrations } = await import("../src/storage/migrations.js");
  const { mkdirSync, readFileSync, utimesSync, writeFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-backup-"));
  try {
    const root = resolve(tmp, "root");
    mkdirSync(resolve(root, "objects"), { recursive: true });
    const dbPath = resolve(root, "state.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    conn.db.prepare("INSERT INTO instruments(symbol,name) VALUES ('AAPL','Apple')").run();
    conn.close();
    const referenced = resolve(root, "objects", "a".repeat(64) + ".gz");
    const orphan = resolve(root, "objects", "b".repeat(64) + ".gz");
    writeFileSync(referenced, "referenced");
    writeFileSync(orphan, "orphan");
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
    const tampered = resolve(backupDir, "objects", "a".repeat(64) + ".gz");
    writeFileSync(tampered, "changed!");
    await assert.rejects(restore(backupDir, resolve(tmp, "restored-2")), /size mismatch|digest mismatch/);
    const removed = await sweep(root, Date.now());
    assert.equal(removed.includes(orphan), true);
    assert.equal(removed.includes(referenced), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
