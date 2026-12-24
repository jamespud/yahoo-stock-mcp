import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Response } from "undici";
import { buildCatalogTasks, CATALOG_VERSION } from "../src/providers/yahoo-catalog.js";
import { makeTask, type YahooTask } from "../src/providers/yahoo-contracts.js";
import {
  discoverCandidatesFromText,
  resumeYahooFull,
  validateManifest,
} from "../src/services/yahoo-full.service.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";
import { createYahooRun, listYahooTasks } from "../src/storage/yahoo-full.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";

const dir = mkdtempSync(join(tmpdir(), "registry-test-"));
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = join(dir, "test.db");
const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
applySqliteMigrations(conn);
conn.close();
process.on("exit", () => {
  closeStorageBackend();
  rmSync(dir, { recursive: true, force: true });
});
// Original capture was after the 00:00 UTC shares publication. period2 is exclusive.
const now = Date.UTC(2026, 11, 24, 2);

test("bundled fallback covers all research keys even without discovery, without requesting overlaps twice", () => {
  const tasks = buildCatalogTasks({ symbols: ["JPM"], includeDiscovery: false }, now);
  const series = tasks
    .filter((t) => ["statements", "series"].includes(t.dataset))
    .flatMap((t) => String(t.request.query!.type).split(","));
  assert.equal(new Set(series.filter((k) => /^EQ\w+_/.test(k))).size, 3559);
  assert.equal(series.length, new Set(series).size);
  assert.ok(series.includes("shares_out") && series.includes("EQIBT_1M"));
  assert.ok(!tasks.some((t) => t.dataset.startsWith("discovery")));
  assert.throws(() => validateManifest({ symbols: ["ABC"], strategy: "typo" }));
  assert.equal(validateManifest({ symbols: ["ABC"], strategy: "incremental" }).strategy, "incremental");
});

test("decoded HTML retains symbols and long financial requests are safely batched", () => {
  const quote = discoverCandidatesFromText(
    'data-url="https://query1.finance.yahoo.com/v7/finance/spark?range=1d&amp;symbols=JPM"',
  );
  assert.deepEqual(quote[0].query, { range: "1d", symbols: "JPM" });
  const types = Array.from({ length: 90 }, (_, i) => "EQ" + String(i).padStart(3, "0") + "_12M");
  const batches = discoverCandidatesFromText(
    'data-url="https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/JPM?period1=0&amp;type=' +
      types.join(",") +
      '"',
  );
  assert.deepEqual(
    batches.flatMap((t) => t.query.type.split(",")),
    types,
  );
});

test("normalization rejects cross-symbol, wrong period and invalid dates; preserves both bases and share revisions", async () => {
  const { readObservations, observationKey } = await import("../src/providers/yahoo-observations.js");
  const value = {
    asOfDate: "2025-12-31",
    dataIdV2: "EQT07",
    periodType: "12M",
    currencyCode: "USD",
    reportedValue: { raw: 0 },
    restatedValue: { raw: 181847000000 },
  };
  const row = {
    meta: { symbol: ["JPM"], type: ["EQT07_12M"] },
    EQT07_12M: [
      value,
      { ...value, periodType: "TTM" },
      { ...value, asOfDate: "2025-02-30" },
      { ...value, dataIdV2: "EQ2CG" },
    ],
  };
  const shares = {
    meta: { symbol: ["JPM"], type: ["shares_out"] },
    timestamp: [1700000000, 1700000000],
    shares_out: [3, 4],
  };
  const rows = readObservations(
    "JPM",
    [row, { ...row, meta: { ...row.meta, symbol: ["IBM"] } }, shares],
    ["EQT07_12M", "shares_out"],
  );
  assert.deepEqual(
    rows.map((r) => r.value).sort((a, b) => a - b),
    [0, 3, 4, 181847000000],
  );
  assert.equal(new Set(rows.map(observationKey)).size, 4);
  assert.equal(readObservations("JPM", [{ ...shares, timestamp: [1] }], ["shares_out"]).length, 0);
});
const key = "EQHEI_12M";
const series = (type: string) =>
  makeTask({
    dataset: "series",
    scopeKey: "symbol:JPM",
    variant: "template:0",
    request: {
      host: "query1.finance.yahoo.com",
      method: "GET",
      path: "/ws/fundamentals-timeseries/v1/finance/timeseries/JPM",
      query: { type, period1: 0, period2: now / 1000, merge: false },
    },
  });
const annual = (year: number, value: number) => ({
  asOfDate: year + "-12-31",
  currencyCode: "USD",
  periodType: "12M",
  restatedValue: { raw: value },
});
function transport(reply: (url: URL) => unknown) {
  return new YahooCaptureTransport({
    now: () => now,
    sleep: async () => {},
    fetcher: async (url) => {
      const res = reply(new URL(url));
      return res instanceof Response ? res : Response.json(res);
    },
  });
}
const fixture = (tasks: YahooTask[], opts = {}) =>
  createYahooRun({
    manifest: { symbols: ["JPM"], includeDiscovery: false, ...opts },
    catalogVersion: CATALOG_VERSION,
    tasks,
    now: new Date(now).toISOString(),
  });
test("resume pins field metadata and idempotently adds only older observations until no progress", async () => {
  const { id } = await fixture([series(key)], { maxRequests: 1 });
  const history = transport((url) => {
    const cutoff = Number(url.searchParams.get("period2")) * 1000;
    const values =
      cutoff === now
        ? [annual(2025, 42)]
        : [annual(2025, 42), annual(2024, 32)].filter((v) => Date.parse(v.asOfDate) <= cutoff);
    return { timeseries: { result: [{ meta: { symbol: ["JPM"], type: [key] }, [key]: values }] } };
  });
  const first = await resumeYahooFull(id, { transport: history });
  assert.equal(first.status, "paused");
  const last = await resumeYahooFull(id, { transport: history, maxRequests: 6 });
  assert.equal(last.requestsUsed, 3);
  const { queryYahooSeries } = await import("../src/storage/yahoo-registry.js");
  const obs = await queryYahooSeries({ runId: id, key });
  assert.deepEqual(obs.rows.map((r: any) => r.value).sort(), [32, 42]);
  assert.equal(
    (await queryYahooSeries({ runId: id, view: "capabilities", symbol: "JPM", key })).rows[0].status,
    "verified",
  );
  assert.equal((await queryYahooSeries({ runId: id, view: "fields", key })).rows[0].canonical, "EBITDA");
  assert.equal((await resumeYahooFull(id, { transport: history })).requestsUsed, 3);
});
test("mixed batches split omitted IDs; HTTP success with metadata only stays distinct from 404", async () => {
  const { id } = await fixture([series("EQIBT_3M,EQWNT_3M")]);
  await resumeYahooFull(id, {
    transport: transport((url) =>
      url.searchParams.get("type") === "EQWNT_3M"
        ? new Response("", { status: 404 })
        : { timeseries: { result: [{ meta: { symbol: ["JPM"], type: ["EQIBT_3M"] } }] } },
    ),
  });
  const { queryYahooSeries } = await import("../src/storage/yahoo-registry.js");
  const result = await queryYahooSeries({ runId: id, view: "capabilities" });
  assert.deepEqual(result.rows.map((r: any) => r.status).sort(), ["metadata_only", "unsupported"]);
});
test("new template schedules scoped probes without executing code or re-labelling conflicting mappings", async () => {
  const asset = makeTask({
    dataset: "discovery-asset",
    scopeKey: "symbol:JPM",
    variant: "template",
    request: {
      host: "s.yimg.com",
      method: "GET",
      path: "/uc/finance/nimbus/_app/immutable/chunks/lazy-v2-incomeStatement_N.D91lc5ga.js",
      purpose: "discovery-asset",
      persistBody: false,
    },
  });
  const { id } = await fixture([asset], { includeDiscovery: true, strategy: "incremental" });
  const source =
    'const x=[{key:"NewItem",title:"NEW_ITEM",dataId:"EQZZ9",level:1,unitClass:"currency"},{key:"Different",title:"DIFFERENT",dataId:"EQHEI",level:1,unitClass:"currency"}]';
  await resumeYahooFull(id, {
    transport: transport((url) =>
      url.host === "s.yimg.com"
        ? new Response(source, { headers: { "content-type": "application/javascript" } })
        : {
            timeseries: {
              result: url.searchParams
                .get("type")!
                .split(",")
                .map((k) => ({ meta: { symbol: ["JPM"], type: [k] }, [k]: [annual(2025, 23)] })),
            },
          },
    ),
  });
  const tasks = await listYahooTasks(id);
  assert.ok(tasks.some((t) => t.dataset === "series" && String(t.request.query?.type).includes("EQZZ9_12M")));
  const { queryYahooSeries } = await import("../src/storage/yahoo-registry.js");
  assert.equal((await queryYahooSeries({ runId: id, key: "EQZZ9_12M" })).rows[0].value, 23);
  assert.equal((await queryYahooSeries({ runId: id, view: "fields", key })).rows[0].canonical, null);
  assert.equal(
    (await sqliteDatabase())
      .prepare("select body_text from yahoo_captures where run_id=? and dataset='discovery-asset'")
      .get(id).body_text,
    "",
  );
});

test("full runner replays the eight-symbol series corpus through the actual SQLite journal and history queue", async () => {
  const { readFileSync } = await import("node:fs");
  const { gunzipSync } = await import("node:zlib");
  const { seriesTasks } = await import("../src/providers/yahoo-catalog.js");
  const { seedCatalog } = await import("../src/providers/yahoo-series.js");
  const sample = JSON.parse(
    gunzipSync(
      readFileSync(new URL("../tests/fixtures/yahoo-research/replay.json.gz", import.meta.url)),
    ).toString(),
  );
  const symbols: string[] = sample.samples.map((o: any) => o.symbol);
  const selected = [...seedCatalog().keys()].filter((k) => k.startsWith("EQ") || k === "shares_out");
  const tasks = symbols.flatMap((s) => seriesTasks(s, selected, now));
  const { id } = await fixture(tasks, { symbols, strategy: "full" });
  const returned = new Set(sample.returned);
  const report = await resumeYahooFull(id, {
    transport: transport((url) => {
      const symbol = decodeURIComponent(url.pathname.split("/").pop()!);
      const s = sample.samples.find((o: any) => o.symbol === symbol);
      const types = url.searchParams.get("type")!.split(",");
      const end = Number(url.searchParams.get("period2"));
      // Re-slice the independent historical corpus at each requested cursor.
      const window = (k: string) =>
        end === now / 1000 ? s.latest[k] : s.backfill[k]?.filter((v: any) => Date.parse(v.asOfDate) <= end * 1000);
      if (types[0] === "shares_out") return { timeseries: { result: [s.shares] } };
      if (types.length === 1 && !returned.has(types[0])) return new Response("", { status: 404 });
      return {
        timeseries: {
          result: types
            .filter((k) => returned.has(k))
            .map((k) => ({ meta: { symbol: [symbol], type: [k] }, [k]: window(k) })),
        },
      };
    }),
  });
  assert.equal(report.tasks.failed ?? 0, 0);
  const db = await sqliteDatabase();
  const totals = db
    .prepare(
      `SELECT count(*) AS n,sum(is_backfill) AS b,count(DISTINCT series_key) AS k FROM yahoo_observations
    WHERE run_id=? AND series_key<>'shares_out'`,
    )
    .get(id);
  assert.deepEqual({ ...totals }, { n: 21767, b: 3506, k: 1519 });
  assert.equal(
    db.prepare("SELECT count(*) n FROM yahoo_observations WHERE run_id=? AND series_key='shares_out'").get(id).n,
    7319,
  );
});

test("old catalog queues are rejected before network access", async () => {
  for (const catalogVersion of ["2026-12-24.v3.2", "2026-12-24.v4"]) {
    const { id } = await createYahooRun({ manifest: { symbols: ["JPM"] }, catalogVersion, tasks: [series(key)] });
    await assert.rejects(
      resumeYahooFull(id, { transport: transport(() => assert.fail("unexpected fetch")) }),
      /catalog version/i,
    );
    assert.equal((await listYahooTasks(id))[0].attempts, 0);
  }
});

test("backfill advances by each key's earliest date across overlapping capped years and a resume", async () => {
  const keys = ["EQHEI_12M", "EQIBT_12M"];
  const { id } = await fixture([series(keys.join(","))], { maxRequests: 1 });
  const cutoffs = new Map(keys.map((k) => [k, [] as number[]]));
  const http = transport((url) => {
    const end = Number(url.searchParams.get("period2")) * 1000;
    return {
      timeseries: {
        result: url.searchParams
          .get("type")!
          .split(",")
          .map((k) => {
            cutoffs.get(k)!.push(end);
            const year = k === keys[0] ? 2025 : 2023;
            const values = Array.from({ length: 8 }, (_, i) => annual(year - i, i))
              .filter((v) => Date.parse(v.asOfDate) <= end)
              .slice(0, 5);
            return { meta: { symbol: ["JPM"], type: [k] }, [k]: values };
          }),
      },
    };
  });
  assert.equal((await resumeYahooFull(id, { transport: http })).status, "paused");
  const report = await resumeYahooFull(id, { transport: http, maxRequests: 8 });
  assert.equal(report.series?.observations, 16);
  assert.equal(report.series?.backfilled, 6);
  assert.equal(report.status, "success");
  assert.equal(cutoffs.get(keys[0])![1], Date.UTC(2021, 11, 31) - 1000);
  assert.equal(cutoffs.get(keys[1])![1], Date.UTC(2019, 11, 31) - 1000);
});

test("wrong historical dataId cannot establish exhaustion or a history boundary", async () => {
  const { id } = await fixture([series(key)]);
  const report = await resumeYahooFull(id, {
    transport: transport((url) => {
      const latest = Number(url.searchParams.get("period2")) === now / 1000;
      return {
        timeseries: {
          result: [
            {
              meta: { symbol: ["JPM"], type: [key] },
              [key]: latest ? [annual(2025, 1)] : [{ ...annual(2024, 2), dataIdV2: "EQZZ9" }],
            },
          ],
        },
      };
    }),
  });
  assert.equal(report.status, "limited");
  assert.equal(
    (await listYahooTasks(id)).find((t) => t.variant.startsWith("history:"))!.terminal,
    "invalid-series",
  );
  assert.equal(
    (await sqliteDatabase()).prepare("SELECT history_end FROM yahoo_field_capabilities WHERE run_id=?").get(id)
      .history_end,
    null,
  );
});

test("only current in-window revenue can satisfy the gate across split statement captures", async () => {
  const keys = ["EQT07_12M", "EQT07_3M"];
  const { id } = await fixture(keys.map((k) => makeTask({ ...series(k), dataset: "statements", variant: k })));
  const report = await resumeYahooFull(id, {
    transport: transport((url) => {
      const k = url.searchParams.get("type")!;
      return {
        timeseries: {
          result: [
            { meta: { symbol: ["JPM"], type: [k] }, [k]: [{ ...annual(2026, 2), periodType: k.split("_")[1] }] },
          ],
        },
      };
    }),
  });
  assert.equal(report.series?.observations, 0);
  assert.equal(report.tasks.failed, 1);
  assert.match(report.issues.join(" "), /missing revenue/);
});

test("legacy names with explicit supplemental identity cannot satisfy compact or archive revenue", async () => {
  const { parseYahooFundamentalsResponse } = await import("../src/providers/yahoo.js");
  const keys = ["annualTotalRevenue", "quarterlyTotalRevenue"];
  const body = {
    timeseries: {
      result: keys.map((k) => ({
        meta: { symbol: ["JPM"], type: [k] },
        [k]: [{ asOfDate: "2025-12-31", currencyCode: "USD", reportedValue: { raw: 3 }, dataIdV2: "EQ2CG" }],
      })),
    },
  };
  const { id } = await fixture([makeTask({ ...series(keys.join(",")), dataset: "statements" })], {
    fullHistory: false,
  });
  const report = await resumeYahooFull(id, { transport: transport(() => body) });
  assert.equal(parseYahooFundamentalsResponse(body, keys).length, 0);
  assert.equal(report.series?.observations, 0);
  assert.equal(report.tasks.failed, 1);
});

test("the frozen series plan is independent of missing or corrupted task batches", async () => {
  const { id } = await fixture([series(key)]);
  const db = await sqliteDatabase();
  const expected = db.prepare("SELECT series_key FROM yahoo_series_plan WHERE run_id=? AND symbol='JPM'").all(id);
  assert.ok(expected.some((r: any) => r.series_key === "shares_out"));
  assert.ok(!expected.some((r: any) => r.series_key === "EQT07_12M"));
});

test("a template change during another paused run cannot change that run's field or its probe schedule", async () => {
  const { queryYahooSeries, keysDue } = await import("../src/storage/yahoo-registry.js");
  const asset = makeTask({
    dataset: "discovery-asset",
    scopeKey: "symbol:JPM",
    variant: "template",
    request: {
      host: "s.yimg.com",
      method: "GET",
      path: "/uc/finance/nimbus/_app/immutable/chunks/lazy-v2-incomeStatement_N.Newhash.js",
      purpose: "discovery-asset",
      persistBody: false,
    },
  });
  const first = await fixture([series("EQT07_12M")], { strategy: "incremental" });
  const second = await fixture([asset], { includeDiscovery: true });
  const r = await resumeYahooFull(second.id, {
    transport: transport(
      () =>
        new Response(
          'const x=[{key:"ChangedRevenue",title:"CHANGED",dataId:"EQT07",level:1,unitClass:"currency"}]',
          { headers: { "content-type": "application/javascript" } },
        ),
    ),
  });
  assert.equal(r.series?.templates.drift, 1);
  assert.equal(r.status, "limited");
  assert.ok(r.issues.some((s) => s.includes("drift")));
  assert.equal(
    (await queryYahooSeries({ runId: first.id, key: "EQT07_12M", view: "fields" })).rows[0].canonical,
    "TotalRevenue",
  );
  const third = await fixture([series("EQT07_12M")]);
  assert.equal(
    (await queryYahooSeries({ runId: third.id, key: "EQT07_12M", view: "fields" })).rows[0].canonical,
    null,
  );
  const db = await sqliteDatabase();
  const keys = ["EQWNT_3M", "EQT07_12M"];
  const absent = await fixture([series("EQWNT_3M")], { strategy: "incremental" });
  await resumeYahooFull(absent.id, { transport: transport(() => new Response("", { status: 404 })) });
  assert.deepEqual(keysDue(db, "JPM", keys, now + 86400000), ["EQT07_12M"]);
  assert.deepEqual(keysDue(db, "JPM", keys, now + 31 * 86400000), keys);
});

test("history never accepts malformed successful replies or silently discards conflicts", async () => {
  const { id } = await fixture([series("EQ58O_12M")]);
  const r = await resumeYahooFull(id, {
    transport: transport((url) =>
      Number(url.searchParams.get("period2")) === now / 1000
        ? {
            timeseries: {
              result: [
                {
                  meta: { symbol: ["JPM"], type: ["EQ58O_12M"] },
                  EQ58O_12M: [annual(2025, 11), annual(2025, 12)],
                },
              ],
            },
          }
        : { unrelated: true },
    ),
  });
  assert.equal(r.series?.conflicts, 1);
  assert.equal(r.tasks.limited, 1);
  assert.equal(r.status, "limited");
});

test("scheduled checks expand weekly across markets and monthly to all periods, and fall back on a broken layout", async () => {
  const { probePlan, checkTemplates } = await import("./yahoo-template-canary.js");
  const daily = probePlan(new Date("2026-12-24T00:00Z"));
  const weekly = probePlan(new Date("2026-12-27T00:00Z"));
  const monthly = probePlan(new Date("2027-01-01T00:00Z"));
  assert.deepEqual(daily.symbols, ["AAPL"]);
  assert.ok(weekly.symbols.includes("0700.HK") && weekly.symbols.includes("7203.T"));
  assert.ok(monthly.history && monthly.keys.length >= 3559);
  const bad = await checkTemplates(
    daily,
    transport(() => new Response("<html></html>")),
  );
  assert.ok(bad.errors.some((s: string) => s.includes("layout")));
});

test("an incoming ID cannot claim another ID's template row, including on future runs", async () => {
  const asset = makeTask({
    dataset: "discovery-asset",
    scopeKey: "symbol:JPM",
    variant: "new",
    request: {
      host: "s.yimg.com",
      method: "GET",
      path: "/uc/finance/nimbus/_app/immutable/chunks/lazy-v2-incomeStatement_N.newid.js",
      purpose: "discovery-asset",
      persistBody: false,
    },
  });
  const { id } = await fixture([asset], { includeDiscovery: true, maxRequests: 1 });
  await resumeYahooFull(id, {
    transport: transport(
      () =>
        new Response('const x=[{key:"EBITDA",title:"EBITDA",dataId:"EQZZ8",level:1,unitClass:"currency"}]', {
          headers: { "content-type": "application/javascript" },
        }),
    ),
  });
  const { queryYahooSeries } = await import("../src/storage/yahoo-registry.js");
  const later = await fixture([series(key)]);
  for (const runId of [id, later.id])
    for (const k of ["EQHEI_12M", "EQZZ8_12M"]) {
      const row = (await queryYahooSeries({ runId, key: k, view: "fields" })).rows[0];
      assert.equal(row.canonical, null);
      assert.equal(row.ambiguous, 1);
    }
});
test("mismatched dataIdV2 cannot satisfy total revenue in compact, full or the verifier", async () => {
  const { parseYahooFundamentalsResponse } = await import("../src/providers/yahoo.js");
  const { revenuePeriod } = await import("./yahoo-verifier-business.js");
  const keys = ["EQT07_12M", "EQT07_3M"];
  const result = keys.map((k) => ({
    meta: { symbol: ["JPM"], type: [k] },
    [k]: [{ ...annual(2025, 44), dataIdV2: "EQ2CG", periodType: k.split("_")[1] }],
  }));
  const body = { timeseries: { result } };
  const { id } = await fixture([makeTask({ ...series(keys.join(",")), dataset: "statements" })]);
  const r = await resumeYahooFull(id, { transport: transport(() => body) });
  assert.equal(r.tasks.failed, 1);
  assert.equal(parseYahooFundamentalsResponse(body, keys).length, 0);
  assert.equal(revenuePeriod(keys[0], result[0][keys[0]] as any[]), null);
});
test("a partial history page retries the omitted series at the same cutoff, never as a current probe", async () => {
  const keys = ["EQIBT_12M", "EQF48_12M"];
  const { id } = await fixture([series(keys.join(","))]);
  const cut = Date.UTC(2025, 11, 31) / 1000 - 1;
  const report = await resumeYahooFull(id, {
    transport: transport((url) => {
      const end = Number(url.searchParams.get("period2"));
      const types = url.searchParams.get("type")!.split(",");
      return {
        timeseries: {
          result: types
            .filter((k) => end !== cut || types.length === 1 || k === keys[0])
            .map((k) => ({
              meta: { symbol: ["JPM"], type: [k] },
              [k]: end < cut ? [] : [annual(end === cut ? 2024 : 2025, 100)],
            })),
        },
      };
    }),
  });
  assert.equal(report.series?.backfilled, 2);
  const retry = (await listYahooTasks(id)).find(
    (t) => t.request.query?.type === keys[1] && Number(t.request.query.period2) === cut,
  );
  assert.match(retry!.variant, /^history:/);
});

test("unsupported trailing balances cannot consume the budget ahead of current template keys", async () => {
  const inc = buildCatalogTasks({ symbols: ["JPM"], strategy: "incremental" }, now);
  const keys = inc
    .filter((t) => t.dataset === "statements")
    .flatMap((t) => String(t.request.query?.type).split(","));
  assert.ok(keys.includes("annualTotalAssets"));
  assert.ok(!keys.includes("trailingTotalAssets"));
  const optional = makeTask({
    ...series("trailingTotalAssets"),
    dataset: "statements",
    variant: "single:trailingTotalAssets",
  });
  const { id } = await fixture([optional, series("EQIBT_1M")]);
  assert.equal((await listYahooTasks(id, { statuses: ["pending"], limit: 1 }))[0].dataset, "series");
});

test("resuming an older probe cannot use a newer run as its previous capability", async () => {
  const k = "EQZ91_12M";
  const first = await fixture([series(k)], { fullHistory: false });
  const later = await fixture([series(k)], { fullHistory: false });
  const http = (values: any[]) =>
    transport(() => ({ timeseries: { result: [{ meta: { symbol: ["JPM"], type: [k] }, [k]: values }] } }));
  await resumeYahooFull(later.id, { transport: http([annual(2025, 1)]) });
  const report = await resumeYahooFull(first.id, { transport: http([]) });
  assert.equal(report.series?.capabilities.metadata_only, 1);
});

test("compact revenue excludes observations outside its request window", async () => {
  const { parseYahooFundamentalsResponse } = await import("../src/providers/yahoo.js");
  const items = [annual(2025, 11), annual(2026, 12)];
  const rows = parseYahooFundamentalsResponse(
    { timeseries: { result: [{ EQT07_12M: items }] } },
    ["EQT07_12M"],
    now / 1000,
  );
  assert.deepEqual(
    rows.map((r) => r.value),
    [11],
  );
});

test("a provider returning only one row per inclusive window cannot hide older data", async () => {
  const { id } = await fixture([series(key)]);
  const report = await resumeYahooFull(id, {
    transport: transport((url) => {
      const end = Number(url.searchParams.get("period2")) * 1000;
      const rows = [annual(2025, 42), annual(2024, 32), annual(2023, 22)]
        .filter((v) => Date.parse(v.asOfDate) <= end)
        .slice(0, 1);
      return { timeseries: { result: [{ meta: { symbol: ["JPM"], type: [key] }, [key]: rows }] } };
    }),
  });
  assert.equal(report.series?.observations, 3);
  assert.equal(report.series?.backfilled, 2);
  assert.equal(report.status, "success");
});
