import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { freshness, readVersions, recordVersion, selectVersion } from "../src/services/yahoo-quality.js";

test("revision_without_hindsight", () => {
  const revised = [
    { id: "revised", key: "k", observedAt: 200, availableAt: 200, revision: "2", value: "2", flags: [] },
    { id: "original", key: "k", observedAt: 100, availableAt: 100, revision: "1", value: "1", flags: [] },
  ];
  assert.equal(selectVersion(revised, 150, true)?.id, "original");
  assert.equal(selectVersion([{ id: "u", key: "k", observedAt: 100, availableAt: null, revision: null, value: null, flags: ["unverified"] }], 1000, true), null);
  assert.equal(freshness(Date.UTC(1993, 8, 30), Date.UTC(2025, 0, 1)), "stale");
  assert.equal(freshness(Date.UTC(1993, 8, 30), null), "unknown");
});

test("version ledger retains conflicts and available time", () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-quality-"));
  try {
    const conn = openDatabase(resolve(tmp, "quality.db"));
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    recordVersion(db, { entityKey: "k", observedAt: 100, availableAt: 120, revision: "r1", value: "10" });
    const conflict = recordVersion(db, { entityKey: "k", observedAt: 100, availableAt: 130, revision: "r1", value: "11" });
    assert.deepEqual(conflict.flags, ["conflict"]);
    const rows = readVersions(db, "k");
    assert.equal(rows.length, 2);
    assert.equal(selectVersion(rows, 110, true), null);
    assert.equal(selectVersion(rows, 130, false)?.value, "11");
    recordVersion(db, { entityKey: "k", observedAt: 200, availableAt: 250, revision: "r3", value: "12" });
    assert.equal(selectVersion(readVersions(db, "k"), 230, true), null);
    assert.equal(selectVersion(readVersions(db, "k"), 250, true)?.value, "12");
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
