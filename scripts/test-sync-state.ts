/** Stock sync outcomes must never write Yahoo cursors. */
import { useMockAgent } from "./offline-providers.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { MockAgent } from "undici";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";

const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-stock-mcp-syncstate-"));
const dbPath = resolve(tmp, "state.db");
const setup = openDatabase(dbPath);
applySqliteMigrations(setup);
setup.close();

process.env.YAHOO_STOCK_MCP_STORAGE_BACKEND = "sqlite";
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = dbPath;

const { recordStockOutcome, syncInvesting, syncSectors } = await import("../src/services/sync.service.js");
const { closeStorageBackend, sqliteDatabase } = await import("../src/storage/sqlite.js");
const db = await sqliteDatabase();

let failures = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err: any) {
    failures++;
    console.error(`FAIL  ${name}\n      ${err?.message ?? String(err)}`);
  }
}
const readState = (id: number): any =>
  db.prepare("SELECT * FROM sync_state WHERE instrument_id = ?").get(id);

await check("full + success records completion without inventing a quote or bar", async () => {
  recordStockOutcome(db, 1, true, true, []);
  const row = readState(1);
  assert.equal(row.full_synced, 1);
  assert.ok(row.last_full_sync_at, "last_full_sync_at must be set");
  assert.equal(row.last_incremental_at, null, "a full sync must not set the incremental time");
  assert.equal(row.last_bar_date, null);
  assert.equal(row.last_quote_at, null);
  assert.equal(row.error_count, 0);
  assert.equal(row.last_error, null);
});

await check("full + failure keeps full_synced false and leaves the quote time unset", async () => {
  recordStockOutcome(db, 2, true, false, ["boom", "last warning"]);
  const row = readState(2);
  assert.equal(row.full_synced, 0);
  assert.equal(row.last_quote_at, null);
  assert.equal(row.error_count, 2, "error_count follows the warning count");
  assert.equal(row.last_error, "last warning", "last_error is the final warning");
});

await check("full + partial preserves projected cursors but stays not-fully-synced", async () => {
  db.exec("INSERT INTO sync_state(instrument_id,last_bar_date,last_quote_at) VALUES(3,'2026-09-10','2026-09-10 00:00:00')");
  recordStockOutcome(db, 3, true, false, ["p"]);
  const row = readState(3);
  assert.equal(row.full_synced, 0);
  assert.equal(row.last_bar_date, "2026-09-10");
  assert.equal(row.last_quote_at, "2026-09-10 00:00:00");
  assert.equal(row.error_count, 1);
});

await check("incremental sets the incremental time and preserves the full-sync record", async () => {
  recordStockOutcome(db, 4, true, true, []);
  const before = readState(4);
  recordStockOutcome(db, 4, false, true, []);
  const after = readState(4);
  assert.equal(after.full_synced, 1, "an incremental sync must not clear full_synced");
  assert.equal(after.last_full_sync_at, before.last_full_sync_at, "the full-sync time is preserved");
  assert.ok(after.last_incremental_at, "last_incremental_at must be set");
  assert.equal(after.last_bar_date, null);
});

await check("a failing incremental keeps the previous quote time", async () => {
  recordStockOutcome(db, 5, true, true, []);
  db.exec("UPDATE sync_state SET last_quote_at='2026-09-11 00:00:00' WHERE instrument_id=5");
  const first = readState(5);
  recordStockOutcome(db, 5, false, false, ["q failed"]);
  const second = readState(5);
  assert.equal(second.last_quote_at, first.last_quote_at, "must keep the old quote time");
  assert.ok(second.last_incremental_at);
  assert.equal(second.error_count, 1);
});

await check("repeated identical writes are idempotent (no duplicate sync_state rows)", async () => {
  recordStockOutcome(db, 6, false, true, []);
  recordStockOutcome(db, 6, false, true, []);
  const rows: any[] = db.prepare("SELECT instrument_id FROM sync_state WHERE instrument_id = 6").all();
  assert.equal(rows.length, 1);
});

await check("Investing cannot bootstrap a Yahoo instrument or call a hidden resolver", async () => {
  await assert.rejects(syncInvesting("NOSUCHSYMBOL"), /missing projected instrument/);
});

await check("a new database retains the default sectors even when Yahoo is unavailable", async () => {
  closeStorageBackend();
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = resolve(tmp, "new.db");
  const agent = new MockAgent();
  useMockAgent(agent);
  agent.get(/.*/).intercept({ path: /.*/ }).reply(404, "offline").persist();
  try {
    const result = await syncSectors();
    assert.equal(result.sectors.length, 12);
    assert.equal(result.status, "failed");
    assert.ok(result.sectors.every((s) => s.runId), "all ETFs must reach Yahoo acquisition");
    const fresh = await sqliteDatabase();
    assert.equal(fresh.prepare("SELECT count(*) n FROM sectors").get().n, 12);
  } finally {
    await agent.close();
  }
});

closeStorageBackend();
rmSync(tmp, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\nsync state tests: ${failures} failure(s)`);
  process.exit(1);
}
console.log("\nsync state tests: all checks passed");
