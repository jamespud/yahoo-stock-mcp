import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { freezeMembers } from "../src/storage/yahoo-members.js";
import { createHash, randomUUID } from "node:crypto";
import { execute } from "../src/services/yahoo-command.js";
import type { YahooTask } from "../src/providers/yahoo-contracts.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";

test("universe retains both conflicting listings as gaps and seeds only unambiguous member IDs", async t => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-member-dispatch-"));
  const previous = { ...process.env };
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = resolve(tmp, "members.db");
  process.env.YAHOO_STOCK_MCP_OBJECT_ROOT = resolve(tmp, "objects");
  t.after(() => {
    closeStorageBackend();
    for (const key of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_OBJECT_ROOT"]) {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(tmp, { recursive: true, force: true });
  });
  const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
  applySqliteMigrations(conn);
  conn.close();
  const calls: string[] = [];
  const quotes = [["XYZ", "NMS"], ["XYZ", "NYQ"], ["ABC", "NMS"]].map(([symbol, exchange]) =>
    ({ symbol, exchange, quoteType: "EQUITY", region: "US" }));
  const transport = {
    async capture(task: YahooTask) {
      calls.push(task.scopeKey);
      const bodyText = JSON.stringify(task.dataset === "screener"
        ? { finance: { result: [{ total: 3, start: 0, quotes, rawCriteria: task.request.body }] } }
        : { quoteResponse: { result: [{ symbol: task.scopeKey.slice(7), regularMarketPrice: 42 }] } });
      return {
        ...task, ...task.request, id: randomUUID(), body: JSON.stringify(task.request.body) ?? null,
        fetchedAt: new Date().toISOString(), status: 200, contentType: "application/json",
        byteLength: Buffer.byteLength(bodyText), digest: createHash("sha256").update(bodyText).digest("hex"),
        bodyText, leaves: [], redactedPaths: [], error: null,
      };
    },
  };
  const result = await execute({ universe: ["US"], datasets: ["quote"], includeDiscovery: false, maxRequests: 5 },
    { transport: transport as any });
  assert.equal(result.exitCode, 2);
  const screen = result.report!.screens![0];
  assert.deepEqual([screen.memberComplete, screen.matched, screen.total], [false, 3, 3]);
  const db = await sqliteDatabase();
  const members = db.prepare("SELECT id FROM yahoo_members WHERE version_id=? ORDER BY symbol,exchange").all(screen.versionId);
  assert.equal(members.length, 3);
  for (const row of members.slice(1)) assert.ok(screen.gaps.includes("ambiguous-member-identity:" + row.id));
  assert.deepEqual(calls, ["universe:US", "symbol:ABC"]);
  const seeds = db.prepare("SELECT query_json FROM yahoo_tasks WHERE dataset='symbol-seed'").all();
  assert.deepEqual(seeds.map((s: any) => JSON.parse(s.query_json).memberId), [members[0].id]);
});

test("universe_freezes_before_fanout", () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-members-"));
  try {
    const dbPath = resolve(tmp, "members.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    const db = conn.db;
    const proof = { round: 1, rawUnique: 2, total: 2, matched: 2, memberComplete: true, rankComplete: false, gaps: [] };
    const rows = [
      { id: "US:A", symbol: "A", market: "US", exchange: "NMS", asset: "EQUITY", firstSeen: 1, validUntil: null },
      { id: "HK:A", symbol: "A", market: "HK", exchange: "XHKG", asset: "EQUITY", firstSeen: 1, validUntil: null },
      { id: "US:ETF", symbol: "ETF", market: "US", exchange: "NMS", asset: "ETF", firstSeen: 1, validUntil: null },
    ];
    const id = freezeMembers(db, "run-1", proof, rows);
    const again = freezeMembers(db, "run-1", proof, rows);
    assert.equal(id, again);
    const equities = db.prepare("SELECT symbol,market FROM yahoo_members WHERE version_id = ? AND asset = 'EQUITY' ORDER BY market,symbol").all(id);
    assert.deepEqual(equities.map((row: any) => `${row.market}:${row.symbol}`), ["HK:A", "US:A"]);
    assert.equal(db.prepare("SELECT member_complete FROM yahoo_member_versions WHERE id=?").get(id)!.member_complete, 1);
    const conflict = freezeMembers(db, "conflict", { ...proof, scopeKey: "universe:US" }, [
      rows[0], { ...rows[0], id: "US:other", exchange: "NYQ" },
    ]);
    const saved = db.prepare("SELECT member_complete, gaps_json FROM yahoo_member_versions WHERE id=?").get(conflict)!;
    assert.equal(saved.member_complete, 0);
    assert.deepEqual(JSON.parse(String(saved.gaps_json)).sort(), [
      "ambiguous-member-identity:US:A", "ambiguous-member-identity:US:other",
    ]);
    assert.throws(() => freezeMembers(db, "run-2", proof, [
      { id: "US:A", symbol: "A", market: "US", exchange: "NMS", asset: "EQUITY", firstSeen: 1, validUntil: null },
      { id: "US:A", symbol: "B", market: "US", exchange: "NMS", asset: "EQUITY", firstSeen: 1, validUntil: null },
    ]), /conflicting member identity/);
    conn.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
