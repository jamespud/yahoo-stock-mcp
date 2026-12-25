import type { TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { YahooTask } from "../src/providers/yahoo-contracts.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";

export async function executionFixture(t: TestContext) {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-exec-"));
  const previous = { ...process.env };
  t.after(() => {
    closeStorageBackend();
    for (const key of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_OBJECT_ROOT", "YAHOO_STOCK_MCP_PYTHON"]) {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(tmp, { recursive: true, force: true });
  });
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = resolve(tmp, "test.db");
  delete process.env.YAHOO_STOCK_MCP_OBJECT_ROOT;
  const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
  try {
    applySqliteMigrations(conn);
  } finally {
    conn.close();
  }
  calls.length = 0;
  return { tmp, db: await sqliteDatabase() };
}

export const calls: string[] = [];
export const quotes = { symbols: ["AAPL", "MSFT"], datasets: ["quote"], includeDiscovery: false };
export const transport = {
  async capture(t: YahooTask) {
    calls.push(t.scopeKey);
    const bodyText = JSON.stringify({
      quoteResponse: { result: [{ symbol: t.scopeKey.slice(7), regularMarketPrice: 42 }] },
    });
    return {
      ...t,
      ...t.request,
      body: t.request.body ? JSON.stringify(t.request.body) : null,
      id: randomUUID(),
      status: 200,
      fetchedAt: new Date().toISOString(),
      bodyText,
      byteLength: Buffer.byteLength(bodyText),
      contentType: "application/json",
      digest: createHash("sha256").update(bodyText).digest("hex"),
      leaves: [],
      redactedPaths: [],
      error: null,
    };
  },
} as any;
