import assert from "node:assert/strict";
import test from "node:test";
import { runWithInvestingRequestHandler } from "../src/providers/investing.js";
import { replayInvestingSnapshot, syncInvesting } from "../src/services/sync.service.js";
import { archiveSnapshot } from "../src/storage/provider-snapshots.js";
import { syncProvider, readProvider } from "../src/services/provider-data.js";
import { executionFixture } from "./yahoo-execution-fixture.js";

function collect(onRequest = () => {}) {
  return runWithInvestingRequestHandler(
    async () => {
      onRequest();
      const investingAsset = {
        ticker: "FIX",
        exchange: "NYSE",
        investingID: 77,
        name: "Fixture",
        financials: {
          incomeStatement: {
            reports: [
              {
                period_end_date: "2025-12-31",
                indicators: { total_revenues_standard: { value: 5 } },
              },
            ],
          },
        },
        dividends: { dividends: { data: [{ div_date: "2025-11-01", div_amount: 4 }] } },
        earnings2: {
          annualForecast: { periods: [{ report_year: 2025, eps_actual: 8 }] },
          futureQuarterlyForecast: { periods: [{ report_year: 2025, report_month: 12, eps_forecast: 2 }] },
        },
      };
      return { status: 200, text: JSON.stringify({ data: { investingAsset } }) };
    },
    () => syncInvesting("FIX", { register: true }),
  );
}

function replay(id: number) {
  return runWithInvestingRequestHandler(
    async () => {
      throw Error("unexpected provider request during replay");
    },
    () => replayInvestingSnapshot("FIX", id),
  );
}

test("late projection failure retains only the archive and supports idempotent offline recovery", async (t) => {
  const { db } = await executionFixture(t);
  db.exec(`CREATE TRIGGER fail_profile BEFORE UPDATE OF name ON instruments
    BEGIN SELECT RAISE(ABORT, 'profile unavailable'); END`);
  const failed = await collect();
  assert.equal(failed.status, "failed");
  assert.equal(failed.components.profile.status, "failed");
  assert.match(failed.warnings[0], /profile unavailable/);
  const id = failed.snapshotId;
  assert.ok(id);
  const archive = db.prepare("SELECT * FROM provider_snapshots WHERE id=?").get(id);
  assert.equal(JSON.parse(archive.request_json).currencyPolicy, "reported-only");
  await assert.rejects(replay(id), /profile unavailable/);
  for (const table of ["instruments", "dividends", "dividends_summary", "earnings", "financial_statements"]) {
    assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0, table);
  }
  db.exec("DROP TRIGGER fail_profile");
  assert.equal((await replay(id)).status, "success");
  await replay(id);
  assert.equal(db.prepare("SELECT count(*) n FROM provider_snapshots").get().n, 1);
  assert.equal(db.prepare("SELECT investing_id FROM instruments").get().investing_id, 77);
  assert.equal(db.prepare("SELECT count(*) n FROM dividends").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM financial_statements").get().n, 0);
  assert.deepEqual(
    db
      .prepare("SELECT report_month FROM earnings ORDER BY period_type")
      .all()
      .map((row: { report_month: number | null }) => row.report_month),
    [null, 12],
  );

  const legacy = JSON.parse(archive.normalized_json);
  legacy.financials[0].currency = "USD";
  legacy.earnings[0].reportMonth = 12;
  const newest = archiveSnapshot(db, "investing", "snapshot", "FIX", { symbol: "FIX" }, "[]", legacy);
  await assert.rejects(replay(id), /newest/);
  await replay(newest);
  assert.equal(db.prepare("SELECT count(*) n FROM financial_statements").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM earnings").get().n, 2);
  db.exec("UPDATE instruments SET investing_id=78");
  await assert.rejects(replay(newest), /identit|bound/i);
});

test("reject aliases before fetch and recheck ownership after fetch", async (t) => {
  const { db } = await executionFixture(t);
  db.exec("INSERT INTO instruments(symbol,yahoo_symbol) VALUES('LOCAL','FIX')");
  let calls = 0;
  assert.equal(
    (
      await collect(() => {
        calls++;
      })
    ).status,
    "failed",
  );
  assert.equal(calls, 0);
  db.exec("UPDATE instruments SET yahoo_symbol=NULL");
  const result = await collect(() => {
    db.exec("UPDATE instruments SET investing_id=77");
  });
  assert.equal(result.status, "failed");
  assert.equal(db.prepare("SELECT count(*) n FROM instruments WHERE symbol='FIX'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM provider_snapshots").get().n, 0);
});

test("provider replay projects only trusted fields and rolls back changes to existing rows", async (t) => {
  const { db } = await executionFixture(t);
  const first = await collect();
  assert.equal(first.status, "success");
  const record = db.prepare("SELECT * FROM provider_snapshots WHERE id=?").get(first.snapshotId);
  const snapshot = JSON.parse(record.normalized_json);
  const field = { ...snapshot.financials[0], currency: "USD" };
  snapshot.financials = [
    field,
    { ...field, periodEnd: "2024-12-31" },
    { ...field, periodEnd: "2024-12-31", value: field.value + 1 },
    { ...field, periodEnd: "2023-12-31", currency: "UNKNOWN" },
  ];
  snapshot.earnings[0].epsActual = 11;
  const id = archiveSnapshot(db, "investing", "snapshot", "FIX", JSON.parse(record.request_json), "[]", snapshot);
  const annual = db.prepare("SELECT eps_actual FROM earnings WHERE period_type='ANNUAL'");
  db.exec(`CREATE TRIGGER fail_profile BEFORE UPDATE OF name ON instruments
    BEGIN SELECT RAISE(ABORT, 'profile unavailable'); END`);
  await assert.rejects(replay(id), /profile unavailable/);
  assert.equal(annual.get().eps_actual, "8.0000");
  assert.equal(db.prepare("SELECT count(*) n FROM financial_statements").get().n, 0);
  db.exec("DROP TRIGGER fail_profile");
  const result = await runWithInvestingRequestHandler(
    async () => {
      throw Error("unexpected provider request during replay");
    },
    () => syncProvider({ dataset: "snapshot", symbol: "FIX", replaySnapshotId: id }),
  );
  assert.equal(result.status, "success");
  assert.equal(result.snapshotId, id);
  assert.equal(annual.get().eps_actual, "11.0000");
  assert.deepEqual(
    db
      .prepare("SELECT period_end FROM financial_statements")
      .all()
      .map((row: { period_end: string }) => row.period_end),
    ["2025-12-31"],
  );
});

test("a registration snapshot cannot be replayed after deletion, even with a recycled local ID", async (t) => {
  const { db } = await executionFixture(t);
  const first = await collect();
  assert.ok(first.snapshotId);
  const owner = db.prepare("SELECT id FROM instruments").get().id;
  db.exec("DELETE FROM instruments");
  await assert.rejects(replay(first.snapshotId), /bound/);
  for (const id of [501, owner]) {
    db.prepare("INSERT INTO instruments(id,symbol,exchange) VALUES (?,'FIX','NYSE')").run(id);
    await assert.rejects(replay(first.snapshotId), /bound/);
    const input = { symbol: "FIX", dataset: "snapshot", snapshotId: first.snapshotId };
    await assert.rejects(readProvider(input), /bound/);
    assert.ok((await readProvider({ ...input, view: "raw" })).text);
    assert.equal(db.prepare("SELECT investing_id FROM instruments").get().investing_id, null);
    db.exec("DELETE FROM instruments");
  }
});

test("conflicting venues reject a first registration and later replay", async (t) => {
  const { db } = await executionFixture(t);
  db.exec("INSERT INTO instruments(symbol,exchange) VALUES ('FIX','LSE')");
  assert.equal((await collect()).status, "failed");
  assert.equal(db.prepare("SELECT count(*) n FROM provider_snapshots").get().n, 0);
  db.exec("UPDATE instruments SET exchange='NYQ'");
  const first = await collect();
  assert.ok(first.snapshotId);
  assert.equal(first.status, "success");
  db.exec("UPDATE instruments SET exchange='LSE'");
  await assert.rejects(replay(first.snapshotId), /exchange/);
});

test("replay keeps original quote freshness and suppresses superseded unknown periods only in reads", async (t) => {
  const { getQuote, getEarnings } = await import("../src/services/query.service.js");
  const { db } = await executionFixture(t);
  const first = await collect();
  assert.ok(first.snapshotId);
  assert.equal((await getQuote("FIX"))?.syncedAt, null);
  db.exec(`INSERT INTO sync_state(instrument_id,yahoo_quote_json,last_quote_at)
    SELECT id,'{"observedAt":"2025-03-02T10:00:00.000Z"}','2025-03-02 10:00:00' FROM instruments;
    INSERT INTO earnings(instrument_id,report_year,report_month,eps_forecast)
    SELECT id,2025,12,'0.1' FROM instruments;
    INSERT INTO earnings(instrument_id,report_year,report_month,eps_forecast)
    SELECT id,2025,3,'0.2' FROM instruments;`);
  await replay(first.snapshotId);
  assert.equal((await getQuote("FIX"))?.syncedAt, "2025-03-02T10:00:00.000Z");
  const rows = (await getEarnings("FIX"))!.earnings;
  assert.equal(rows.length, 3);
  assert.equal(rows.find(row => row.period_type === "UNKNOWN")?.report_month, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM earnings").get().n, 4);
});

test("a matching migration binding alone cannot authorize replay of a pre-policy snapshot", async (t) => {
  const { db } = await executionFixture(t);
  const first = await collect();
  assert.ok(first.snapshotId);
  db.exec(`UPDATE provider_snapshots SET request_json=json_remove(request_json,'$.bindingPolicy');
    DELETE FROM instruments;
    INSERT INTO instruments(id,symbol,exchange,investing_id) VALUES(1,'FIX','NYSE',77);
    UPDATE provider_snapshot_bindings SET instrument_id=1`);
  await assert.rejects(replay(first.snapshotId), /capture-time ownership/);
  assert.ok((await readProvider({ dataset: "snapshot", symbol: "FIX", view: "raw" })).text);
});
