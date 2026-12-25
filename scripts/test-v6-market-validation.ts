import assert from "node:assert/strict";
import { test } from "node:test";
import { makeTask, type Capture } from "../src/providers/yahoo-contracts.js";
import { businessError } from "../src/services/yahoo-validation.js";
import { businessAudit } from "./yahoo-verifier-business.js";

const start = Date.parse("2024-01-02T14:30:00Z") / 1000;
const expiration = Date.parse("2026-12-31T00:00:00Z") / 1000;
const fetchedAt = "2024-01-02T16:00:00Z";

function validate(symbol: string, dataset: string, payload: unknown) {
  const task = makeTask({
    scopeKey: "symbol:" + symbol, dataset, variant: "root",
    request: { method: "GET", host: "query1.finance.yahoo.com", path: "/",
      query: { interval: "1d", period1: start - 86400, period2: start + 86400 } },
  });
  return businessError(task, { fetchedAt, bodyText: JSON.stringify(payload) } as Capture);
}

function options(symbol: string, root: string) {
  return { optionChain: { result: [{
    underlyingSymbol: symbol, quote: { symbol }, expirationDates: [expiration],
    options: [{ expirationDate: expiration, puts: [], calls: [
      { contractSymbol: root + "261231C00450000", expiration, strike: 450 },
    ] }],
  }] } };
}

test("class shares bind the Yahoo ticker to the OCC root throughout capture and audit", () => {
  for (const [symbol, root] of [["BRK-B", "BRKB"], ["BF-B", "BFB"], ["AAPL", "AAPL"]]) {
    const payload = options(symbol, root);
    assert.equal(validate(symbol, "options", payload), null);
    const errors: string[] = [];
    const audit = businessAudit({ symbols: [symbol], datasets: ["options"] }, Date.now(), [], errors);
    audit.observe({ dataset: "options", scope_key: "symbol:" + symbol, status: "complete" },
      { http_status: 200, body_text: JSON.stringify(payload), query_json: "{}", variant: "root" },
      reason => errors.push(reason));
    assert.deepEqual(errors, []);
  }
  assert.ok(validate("BRK-B", "options", options("BRK-B", "BRKA")));
  assert.ok(validate("BRK-B", "options", options("BRKB", "BRKB")));
  assert.ok(validate("BTC-USD", "options", options("BTC-USD", "BTCUSD")));
  const wrong = options("BRK-B", "BRKB");
  wrong.optionChain.result[0].options[0].calls[0].strike = 45;
  assert.ok(validate("BRK-B", "options", wrong));
});

test("a valid close cannot mask invalid data in another in-window bar", () => {
  const chart = (quote: object) => validate("AAPL", "chart", { chart: { result: [{
    meta: { symbol: "AAPL", dataGranularity: "1d" }, timestamp: [start - 86400, start],
    indicators: { quote: [quote] },
  }] } });
  assert.match(chart({ close: [42, "bad"] })!, /malformed/);
  assert.match(chart({ close: [42, 43], high: ["bad", 45] })!, /malformed/);
  assert.match(chart({ close: [42] })!, /malformed/);
  assert.match(chart({ close: [42, 43], volume: [50, -1] })!, /malformed/);
  assert.equal(chart({ close: [42, null] }), null);
});

test("a still-open session cannot establish completed daily coverage", () => {
  const daily = (end: number, timestamp = start) => validate("AAPL", "chart", { chart: { result: [{
    meta: { symbol: "AAPL", dataGranularity: "1d", currentTradingPeriod: { regular: { start, end } } },
    timestamp: [timestamp], indicators: { quote: [{ close: [42] }] },
  }] } });
  assert.equal(daily(start + 23400), "no in-window bars");
  assert.equal(daily(start + 5400), null);
  assert.equal(daily(start + 23400, start - 86400), null);
});
