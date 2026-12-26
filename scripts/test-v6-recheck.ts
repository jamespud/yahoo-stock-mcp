import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { execute, recheckDisputes } from "../src/services/yahoo-command.js";
import { verifyV6 } from "./verify-yahoo-v6.js";
import { getIntradayBars } from "../src/services/query.service.js";
import { executionFixture } from "./yahoo-execution-fixture.js";
import { readRevisions } from "../src/services/yahoo-recheck.js";
import { freezeInput } from "../src/storage/yahoo-input.js";
import { project } from "../src/services/yahoo-project.js";
import { spawnSync } from "node:child_process";

const start = Date.parse("2026-12-21T14:30:00Z") / 1000;
const now = () => Date.parse("2026-12-24T12:00:00Z");
const date = "2026-12-21";

async function fixture(t: TestContext, tail?: "sparse" | "orphan") {
  const { db } = await executionFixture(t);
  const calls: string[] = [];
  const state = { volume: 8, missing: false, extra: false, time: now() - 10000 };
  const transport = new YahooCaptureTransport({
    now: () => state.time,
    fetcher: async (raw) => {
      const query = new URL(raw).searchParams;
      const iv = query.get("interval")!;
      calls.push(iv);
      const n = iv === "1m" ? (state.missing ? 4 : 5) : 1;
      const timestamp = Array.from({ length: n + Number(state.extra) }, (_, i) => start + i * 60);
      // The second window has only one quoted minute, like HK closing auctions.
      if (tail && iv === "1m") timestamp.push(start + 480);
      if (tail === "sparse" && iv === "5m") timestamp.push(start + 300);
      const volume = Array(timestamp.length).fill(1);
      if (tail && iv === "1m") volume[volume.length - 1] = state.time === now() ? 1763400 : 0;
      if (iv === "1m") volume[0] = state.volume;
      if (iv === "5m") volume[0] = 5;
      const meta = {
        symbol: "AAPL",
        currency: "USD",
        exchangeName: "NMS",
        dataGranularity: iv,
        tradingPeriods: [[{ start, end: start + 600 }]],
      };
      const px = Array(timestamp.length).fill(10);
      const quote = { open: px, high: px, low: px, close: px, volume };
      return Response.json({ chart: { result: [{ meta, timestamp, indicators: { quote: [quote] } }] } });
    },
  });
  const read = () => getIntradayBars("AAPL", "5m", date, date);
  await execute(
    {
      symbols: ["AAPL"],
      datasets: ["chart"],
      outputs: ["standard"],
      includeDiscovery: false,
      from: date,
      to: "2026-12-22",
    },
    { now, transport }
  );
  assert.equal((await read()).qualityGapCount, 1);
  calls.length = 0;
  state.volume = 1;
  state.time = now();
  const check = (maxRequests = 2, dryRun = false) =>
    recheckDisputes("AAPL", { maxRequests, dryRun, transport, now });
  return { db, calls, state, read, check, transport };
}

test("recheck plans only native intervals, pauses without publishing, then resumes once", async (t) => {
  const { db, calls, check, transport, read } = await fixture(t);
  const before = db.prepare("SELECT total_changes() n").get()!.n;
  const preview = await check(2, true);
  assert.equal(preview.minimumRequests, 2);
  assert.equal(db.prepare("SELECT total_changes() n").get()!.n, before);
  assert.equal(calls.length, 0);
  const paused = await check(1);
  assert.equal(paused.status, "paused");
  assert.equal(paused.exitCode, 2);
  assert.equal(calls.length, 1);
  assert.equal((await read()).qualityGapCount, 1);
  const done = await execute({ resume: paused.id }, { maxRequests: 2, now, transport });
  assert.equal(done.exitCode, 0, JSON.stringify(done));
  assert.deepEqual([...calls].sort(), ["1m", "5m"]);
  assert.equal(done.recheck.resolved, 1);
  assert.equal(done.recheck.revisions["1m"], 1);
  assert.equal((await read()).bars[0].volume, 5);
  assert.deepEqual((await execute({ resume: paused.id }, { now, transport })).recheck, done.recheck);
  assert.equal((await check()).recheck.targeted, 0);
  assert.equal(calls.length, 2);
});

test("a half pair cannot enter analysis or be projected as a standalone capture", async (t) => {
  const { db, check, transport } = await fixture(t);
  const first = await check(1);
  assert.equal((await project(db, first.id, first.id)).status, "failed");
  assert.throws(() => freezeInput(db, [first.id]), /incomplete recheck/);
  const later = () => now() + 60000;
  await execute({ resume: first.id }, { now: later, maxRequests: 2, transport });
  const input = freezeInput(db, [first.id]);
  assert.equal(input.objects.length, 2);
  assert.deepEqual(input.objects.map((o) => o.metadata?.recheck?.starts.length).sort(), [1, 5]);
  assert.ok(input.objects.every((o) => o.metadata?.recheck?.availableAt === later()));
});

for (const missing of [false, true])
  test("recheck keeps isolation when " + (missing ? "minutes are missing" : "the dispute persists"), async (t) => {
    const { check, read, state } = await fixture(t);
    state.missing = missing;
    state.volume = 7;
    const result = await check();
    assert.equal(result.status, "limited");
    assert.equal(result.recheck[missing ? "insufficient" : "disputed"], 1);
    assert.equal(result.recheck.revisions["1m"], missing ? 0 : 1);
    assert.equal(result.recheck.deferredRevisions["1m"], missing ? 1 : 0);
    assert.equal((await read()).qualityGapCount, 1);
    const minute = (await getIntradayBars("AAPL", "1m", date, date)).bars[0];
    assert.equal(minute.volume, missing ? 8 : 7);
  });

test("an intervening refresh supersedes the pinned pair", async (t) => {
  const { check, read, state, transport } = await fixture(t);
  const first = await check(1);
  state.time += 2000;
  state.volume = 10;
  await execute(
    {
      symbols: ["AAPL"],
      datasets: ["chart"],
      outputs: ["standard"],
      includeDiscovery: false,
      from: date,
      to: "2026-12-22",
    },
    { now: () => state.time, transport }
  );
  state.time += 2000;
  state.volume = 1;
  const done = await execute({ resume: first.id }, { now: () => state.time, maxRequests: 2, transport });
  assert.equal(done.recheck.superseded, 1);
  assert.equal(done.status, "limited");
  assert.equal((await read()).qualityGapCount, 1);
  assert.equal((await getIntradayBars("AAPL", "1m", date, date)).bars[0].volume, 10);
});

test("CLI preview is offline, validates combinations and never bootstraps a missing DB", async (t) => {
  const { db } = await fixture(t);
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "sync", "--recheck-disputes", "--symbol", "AAPL", ...args],
      { encoding: "utf8" }
    );
  const before = db.prepare("SELECT count(*) n FROM yahoo_runs").get()!.n;
  const preview = cli("--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).minimumRequests, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_runs").get()!.n, before);
  assert.notEqual(cli().status, 0);
  assert.notEqual(cli("--intraday", "1m", "--dry-run").status, 0);
});

test("the audit and frozen input ignore unpaired tail samples in a wider chart", async (t) => {
  const { state, check, db } = await fixture(t);
  state.extra = true;
  const result = await check();
  assert.equal(result.exitCode, 0);
  const audit = await verifyV6(["--db", process.env.YAHOO_STOCK_MCP_SQLITE_PATH!]);
  assert.equal(audit.results.projectedBars, "complete", JSON.stringify(audit.gaps));
  assert.equal(freezeInput(db, [result.id]).objects.length, 2);
});

test("recheck revisions expose both evidence references and can be paged without another fetch", async (t) => {
  const { check, calls } = await fixture(t);
  const result = await check();
  const page = await readRevisions(result.id, 0, 1);
  assert.equal(page.total, 1);
  assert.equal(page.rows[0].verdict, "consistent");
  assert.equal(page.nextOffset, null);
  assert.deepEqual(page.rows[0].fields, ["volume"]);
  assert.equal(page.rows[0].after.runId, result.id);
  assert.notEqual(page.rows[0].before.runId, result.id);
  assert.equal((await readRevisions(result.id, 1, 1)).rows.length, 0);
  assert.equal(calls.length, 2);
});

test("expired disputes are limited without a fetch and an invalid request budget is rejected", async (t) => {
  const { transport, check, calls } = await fixture(t);
  await assert.rejects(check(0), /max-requests/);
  const result = await recheckDisputes("AAPL", { now: () => now() + 32 * 86400000, transport, maxRequests: 1 });
  assert.equal(result.status, "limited");
  assert.equal(result.recheck.insufficient, 1);
  assert.equal(calls.length, 0);
});

test("a failed commit rolls back both intervals and can resume from both captures", async (t) => {
  const { db, check, read, calls, transport } = await fixture(t);
  db.exec(`CREATE TEMP TRIGGER fail_pair BEFORE INSERT ON yahoo_projection_receipts
    BEGIN SELECT RAISE(ABORT, 'simulated commit failure'); END`);
  const failed = await check();
  assert.equal(failed.status, "failed");
  assert.equal((await read()).qualityGapCount, 1);
  assert.equal((await getIntradayBars("AAPL", "1m", date, date)).bars[0].volume, 8);
  db.exec("DROP TRIGGER fail_pair");
  const retry = await execute({ resume: failed.id }, { now, transport });
  assert.equal(retry.status, "success");
  assert.equal(retry.recheck.resolved, 1);
  assert.equal(calls.length, 2);
});

test("a same-clock revision stays isolated", async (t) => {
  const { state, check, read } = await fixture(t);
  state.time -= 10000;
  const result = await check();
  assert.equal(result.status, "limited");
  assert.equal(result.recheck.superseded, 1);
  assert.equal((await readRevisions(result.id, 0, 10)).total, 0);
  assert.equal((await read()).qualityGapCount, 1);
});

test("an overlapping native start cannot be released by a neighbor's minutes", async (t) => {
  const { db, check, read } = await fixture(t);
  db.exec(`INSERT INTO yahoo_intraday_evidence
  (instrument_id,bar_interval,ts,run_id,capture_id,observed_ms,currency,exchange,eligible,ohlcv,status,checked_ms)
  SELECT instrument_id,bar_interval,datetime(ts,'+1 minute'),run_id,capture_id,observed_ms,currency,exchange,eligible,ohlcv,'unconfirmed',checked_ms
  FROM yahoo_intraday_evidence WHERE bar_interval='5m'`);
  const result = await check();
  assert.equal(result.status, "limited");
  assert.equal(result.recheck.insufficient, 1);
  assert.equal((await read()).qualityGapCount, 1);
});

test("a sparse closing window reports an unpublished revision without changing the target result", async (t) => {
  const { check, transport, calls, db } = await fixture(t, "sparse");
  const result = await check();
  assert.equal(result.status, "success");
  assert.equal(result.recheck.resolved, 1);
  assert.deepEqual(result.recheck.revisions, { "1m": 1, "5m": 0 });
  const first = await readRevisions(result.id, 0, 1);
  assert.equal(first.total, 2);
  assert.equal(first.rows[0].published, true);
  assert.equal(first.nextOffset, 1);
  const last = await readRevisions(result.id, 1, 1);
  const change = last.rows[0];
  assert.equal(change.timestampMs, (start + 480) * 1000);
  assert.equal(change.windowStartMs, (start + 300) * 1000);
  assert.equal(change.published, false);
  assert.equal(change.reason, "missing-or-incompatible-bars");
  assert.deepEqual(change.fields, ["volume"]);
  assert.notEqual(change.before.runId, result.id);
  assert.equal(change.after.runId, result.id);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(result.recheck.deferredRevisions, { "1m": 1, "5m": 0 });
  assert.equal((await getIntradayBars("AAPL", "1m", date, date)).bars.at(-1)?.volume, 0);
  const input = freezeInput(db, [result.id]);
  assert.deepEqual(input.objects.map((o) => o.metadata?.recheck?.starts.length).sort(), [1, 5]);
  assert.deepEqual((await execute({ resume: result.id }, { now, transport })).recheck, result.recheck);
  assert.equal(calls.length, 2);
});

test("a changed minute without a native parent is auditable but never published", async (t) => {
  const { check, transport } = await fixture(t, "orphan");
  const result = await check();
  const page = await readRevisions(result.id, 0, 10);
  assert.equal(page.total, 2);
  const change = page.rows.find((r) => !r.published)!;
  assert.equal(change.windowStartMs, undefined);
  assert.equal(change.reason, "missing-native-window");
  assert.equal(change.timestampMs, (start + 480) * 1000);
  assert.equal((await getIntradayBars("AAPL", "1m", date, date)).bars.at(-1)?.volume, 0);
  assert.deepEqual((await execute({ resume: result.id }, { now, transport })).recheck, result.recheck);
});
