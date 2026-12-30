import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { financialReplacement } from "../src/storage/upsert.js";

test("upgrading keeps the legacy statement after Yahoo replaces it in the standard view", (t) => {
  const conn = openDatabase(":memory:");
  t.after(() => conn.close());
  applySqliteMigrations(conn, loadSqliteMigrations().filter(m => m.version < "0035"));
  const { db } = conn;
  db.exec(`INSERT INTO instruments(id,symbol,investing_id) VALUES (1,'FIX',77);
    INSERT INTO financial_statements(instrument_id,statement_type,period_type,period_end,field_name,value)
    VALUES(1,'INCOME','ANNUAL','2025-12-31','profit','123.0001')`);
  applySqliteMigrations(conn);
  const keep = financialReplacement("investing");
  db.prepare(`INSERT INTO financial_statements(instrument_id,statement_type,period_type,period_end,field_name,value,currency,source)
    VALUES(1,'INCOME','ANNUAL','2025-12-31','profit','456','EUR','yahoo')
    ON CONFLICT DO UPDATE SET ${keep.sql}`).run(...keep.params);
  assert.equal(db.prepare("SELECT value FROM financial_statements").get()?.value, "456");
  assert.deepEqual({ ...db.prepare(`SELECT value,currency,source,provider_id FROM investing_statement_history
    WHERE local_symbol='FIX' AND period_end='2025-12-31' AND field_name='profit'`).get() },
    { value: "123.0001", currency: "UNKNOWN", source: "investing", provider_id: 77 });
});
