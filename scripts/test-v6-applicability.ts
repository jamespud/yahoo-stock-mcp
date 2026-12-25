import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildCatalogTasks, CATALOG_VERSION } from "../src/providers/yahoo-catalog.js";
import { makeTask, type YahooTask } from "../src/providers/yahoo-contracts.js";
import { resumeYahooFull } from "../src/services/yahoo-full.service.js";
import { createYahooRun, listYahooTasks } from "../src/storage/yahoo-full.js";
import { executionFixture, transport as fixture } from "./yahoo-execution-fixture.js";

function offline(response: (task: YahooTask) => unknown) {
  return { async capture(task: YahooTask) {
    const bodyText = JSON.stringify(response(task));
    return { ...await fixture.capture(task), bodyText, byteLength: Buffer.byteLength(bodyText),
      digest: createHash("sha256").update(bodyText).digest("hex") };
  } };
}

const keys = ["EQT07_12M", "EQT07_3M"];
function revenueRun(symbol: string) {
  const manifest = { symbols: [symbol], datasets: ["quote", "statements"], includeDiscovery: false };
  const catalog = buildCatalogTasks(manifest);
  const quote = catalog.find(task => task.dataset === "quote")!;
  const series = catalog.find(task => task.dataset === "statements")!;
  const statements = makeTask({ ...series, request: { ...series.request, query: { type: keys.join(",") } } });
  return createYahooRun({ manifest, catalogVersion: CATALOG_VERSION, tasks: [quote, statements] });
}

for (const first of ["statements", "quote"]) {
  for (const [symbol, quoteType] of [["SPY", "ETF"], ["QQQ", "ETF"], ["AAPL", "EQUITY"], ["MSFT", "UNKNOWN"]]) {
    test(`${symbol} metadata-only revenue with ${first} first`, async t => {
      const { db } = await executionFixture(t);
      const { id } = await revenueRun(symbol);
      // The tenth dispatch is reserved for background work, including statements.
      db.prepare("UPDATE yahoo_scheduler_state SET slot=?").run(first === "statements" ? 9 : 0);
      const order: string[] = [];
      const transport = offline(task => {
        order.push(task.dataset);
        return task.dataset === "quote"
          ? { quoteResponse: { result: [{ symbol, quoteType, regularMarketPrice: 42 }] } }
          : { timeseries: { result: keys.map(type => ({ meta: { symbol: [symbol], type: [type] } })) } };
      });
      if (symbol === "QQQ") {
        const paused = await resumeYahooFull(id, { transport, maxRequests: 1 });
        assert.equal(paused.status, "paused");
      }
      const report = await resumeYahooFull(id, { transport, maxRequests: 2 });
      assert.equal(order[0], first);
      assert.equal(order.length, 2);
      const [row] = await listYahooTasks(id, { datasets: ["statements"] });
      if (quoteType === "ETF") {
        assert.equal(report.status, "limited");
        assert.equal(row.status, "limited");
        assert.equal(row.terminal, "metadata-only");
        assert.doesNotMatch(report.issues.join(" "), /missing revenue/);
      } else {
        assert.equal(row.status, "failed");
        assert.equal(row.terminal, "missing-revenue");
        assert.match(report.issues.join(" "), /missing revenue: 12M, 3M/);
      }
    });
  }
}

test("an ETF quote recovered on resume leaves no stale revenue failure", async t => {
  await executionFixture(t);
  const { id } = await revenueRun("SPY");
  const first = await resumeYahooFull(id, { transport: offline(task => {
    if (task.dataset === "quote") throw Error("offline");
    return { timeseries: { result: keys.map(type => ({ meta: { symbol: ["SPY"], type: [type] } })) } };
  }) });
  assert.ok(first.tasks.failed);
  const transport = offline(() => ({ quoteResponse: { result: [{ symbol: "SPY", quoteType: "ETF", regularMarketPrice: 42 }] } }));
  assert.equal((await resumeYahooFull(id, { transport })).status, "limited");
});

test("a fund with no revenue keys stays limited after individual retries", async t => {
  await executionFixture(t);
  const { id } = await revenueRun("VFIAX");
  const transport = offline(task => task.dataset === "quote"
    ? { quoteResponse: { result: [{ symbol: "VFIAX", quoteType: "MUTUALFUND", regularMarketPrice: 42 }] } }
    : { timeseries: { result: [] } });
  const report = await resumeYahooFull(id, { transport });
  assert.equal(report.status, "limited");
  assert.equal(report.tasks.limited, 2);
});

const empty = { underlyingSymbol: "0700.HK", expirationDates: [], options: [] };
for (const [name, result, expected] of [
  ["no expiries", empty, "limited"],
  ["wrong underlying", { ...empty, underlyingSymbol: "AAPL" }, "failed"],
  ["wrong quote", { ...empty, quote: { symbol: "AAPL" } }, "failed"],
  ["missing options", { ...empty, options: undefined }, "failed"],
  ["unlisted chain", { ...empty, options: [{ expirationDate: 10 }] }, "failed"],
] as const) {
  test(`0700.HK option root with ${name}`, async t => {
    await executionFixture(t);
    const manifest = { symbols: ["0700.HK"], datasets: ["options"], includeDiscovery: false };
    const tasks = buildCatalogTasks(manifest);
    const { id } = await createYahooRun({ manifest, catalogVersion: CATALOG_VERSION, tasks });
    const transport = offline(() => ({ optionChain: { result: [result] } }));
    const report = await resumeYahooFull(id, { transport });
    assert.equal(report.captures, 1);
    assert.equal((await listYahooTasks(id))[0].status, expected);
    if (expected === "limited") assert.equal(report.status, "limited");
  });
}
