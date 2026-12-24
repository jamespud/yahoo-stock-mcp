import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { freezeMembers } from "../src/storage/yahoo-members.js";

test("universe_freezes_before_fanout", () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-members-"));
  try {
    const dbPath = resolve(tmp, "members.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    const proof = { round: 1, rawUnique: 2, total: 2, matched: 2, memberComplete: true, rankComplete: false, gaps: [] };
    const id = freezeMembers(db, "run-1", proof, [
      { id: "A", symbol: "A", market: "US", exchange: "NMS", asset: "EQUITY", firstSeen: 1, validUntil: null },
      { id: "B", symbol: "B", market: "US", exchange: "NMS", asset: "EQUITY", firstSeen: 1, validUntil: null },
    ]);
    const equities = db.prepare("SELECT symbol FROM yahoo_members WHERE version_id = ? AND asset = 'EQUITY' ORDER BY symbol").all(id).map((r:any)=>r.symbol);
    assert.deepEqual(equities, ["A", "B"]);
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
