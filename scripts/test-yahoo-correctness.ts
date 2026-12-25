// Deterministic Yahoo contract regressions. No real network or database access.
import { useMockAgent } from "./offline-providers.js";
import assert from "node:assert/strict";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { assertIntradayParity, assertNewsLimit, assertRevenueCoverage } from "./yahoo-contracts.js";

const { fetchYahooIntradayBars, fetchYahooNews } = await import("./yahoo-canary-client.js");
const { parseYahooFundamentalsResponse } = await import("../src/providers/yahoo.js");

const originalDispatcher = getGlobalDispatcher();

async function withYahooMock<T>(run: (agent: MockAgent) => Promise<T>): Promise<T> {
  const agent = new MockAgent();
  useMockAgent(agent);
  try {
    return await run(agent);
  } finally {
    await agent.close();
    setGlobalDispatcher(originalDispatcher);
  }
}

const INTERVALS = ["1m", "5m", "15m", "30m", "60m"] as const;
const DAY = 86400;

function chart(timestamp: number[], quote: object) {
  return { chart: { result: [{ timestamp, indicators: { quote: [quote] } }], error: null } };
}

async function checkIntradayPagination() {
  const start = Date.UTC(2026, 11, 1) / 1000;
  const boundary = start + 8 * DAY;
  const end = start + 23 * DAY;
  for (const interval of INTERVALS) {
    await withYahooMock(async (agent) => {
      const pages: Array<[number, number]> = [];
      const replies = [
        chart([end - 60, start + 120, start - 1, boundary, start, start, start, start + 60],
          { close: [999, 12, 999, 999, 9, 10, null, 11], volume: [0, 120, 0, 0, 90, 100, 0, 110] }),
        // Yahoo zeroes the first volume of a request. The leading day must be discarded.
        chart([boundary - 60, boundary], { close: [999, 13], volume: [0, 130] }),
        chart([], {}),
        chart([end - 60, end], { close: [14, 999], volume: [140, 0] }),
      ];
      agent.get("https://query1.finance.yahoo.com")
        .intercept({ path: (p: string) => p.startsWith("/v8/finance/chart/PAGE") })
        .reply(({ path }) => {
          const params = new URL(path, "https://query1.finance.yahoo.com").searchParams;
          pages.push([Number(params.get("period1")), Number(params.get("period2"))]);
          return httpJsonReply(replies[pages.length - 1] ?? chart([], {}));
        }).persist();
      const bars = await fetchYahooIntradayBars("PAGE", interval, "2026-12-01", "2026-12-23");
      assert.deepEqual(pages, [
        [start, boundary], [boundary - DAY, start + 15 * DAY],
        [start + 14 * DAY, start + 22 * DAY], [start + 21 * DAY, end],
      ], interval);
      assert.deepEqual(bars.map((x) => [Date.parse(x.ts) / 1000, x.close, x.volume]), [
        [start, 10, 100], [start + 60, 11, 110], [start + 120, 12, 120],
        [boundary, 13, 130], [end - 60, 14, 140],
      ], interval);
    });
  }
  console.log("  ok  long windows preserve volume across overlapping pages and empty sessions");
}

async function checkSessionVolume() {
  const open = Date.parse("2026-12-21T01:30:00Z") / 1000;
  const afternoon = Date.parse("2026-12-21T05:00:00Z") / 1000;
  await withYahooMock(async (agent) => {
    agent.get("https://query1.finance.yahoo.com")
      .intercept({ path: (p: string) => p.startsWith("/v8/finance/chart/0700.HK") })
      .reply(({ path }) => {
        const params = new URL(path, "https://query1.finance.yahoo.com").searchParams;
        const lo = Number(params.get("period1"));
        const hi = Number(params.get("period2"));
        if (lo > afternoon || hi <= afternoon) return httpJsonReply(chart([], {}));
        return httpJsonReply(chart([afternoon], { close: [349.2], volume: [lo > open ? 0 : 465901] }));
      }).persist();
    const bars = await fetchYahooIntradayBars("0700.HK", "1m", "2026-12-17", "2026-12-23");
    assert.deepEqual(bars.map((bar) => bar.volume), [465901]);
  });
  console.log("  ok  a Hong Kong afternoon session keeps its opening volume");
}

async function checkMalformedPage() {
  const ts = Date.UTC(2026, 11, 1) / 1000;
  for (const invalid of [chart([ts], {}), chart([ts], { close: "1" }),
    chart([ts + 8 * DAY, ts + 8 * DAY + 60], { close: [10, "11"] }), chart([ts, ts + 60], { close: [10] }),
    { chart: { result: [true] } }, { chart: { result: null } }]) {
    await withYahooMock(async (agent) => {
      const pool = agent.get("https://query1.finance.yahoo.com");
      const path = (p: string) => p.startsWith("/v8/finance/chart/BAD");
      pool.intercept({ path }).reply(200, chart([ts], { close: [1] }));
      pool.intercept({ path }).reply(200, invalid).persist();
      await assert.rejects(fetchYahooIntradayBars("BAD", "1m", "2026-12-01", "2026-12-09"),
        /yahoo chart:.*(quote|close|result)/i);
    });
  }
  console.log("  ok  malformed second pages reject the entire intraday request");
}

function yahooFundamentalsResult(series: Record<string, any[]>) {
  return {
    timeseries: {
      result: [
        {
          meta: { symbol: ["AAPL"], type: Object.keys(series) },
          ...series,
        },
      ],
    },
  };
}

function checkRevenueSelection() {
  // Yahoo income statement totals diverge from the supplemental disclosure for these issuers.
  for (const [symbol, periodType, asOfDate, total, supplemental, expectedPeriod] of [
    ["JPM", "12M", "2025-12-31", 181847000000, 182447000000, "ANNUAL"],
    ["JPM", "3M", "2026-06-30", 52852000000, 57347000000, "QUARTERLY"],
    ["BRK-B", "12M", "2025-12-31", 410522000000, 371444000000, "ANNUAL"],
    ["BRK-B", "TTM", "2026-09-30", 438990000000, 395362000000, "LTM"],
  ] as const) {
    const row = (key: string, raw: number) => ({
      meta: { symbol: [symbol], type: [key] },
      [key]: [{ asOfDate, periodType, currencyCode: "USD", restatedValue: { raw } }],
    });
    const disclosure = row("EQ2CG_" + periodType, supplemental);
    const actual = row("EQT07_" + periodType, total);
    const keys = ["annualTotalRevenue", "quarterlyTotalRevenue", "trailingTotalRevenue"];
    const fields = parseYahooFundamentalsResponse({ timeseries: { result: [disclosure, actual] } }, keys);
    assert.deepEqual(fields.map(f => [f.fieldName, f.periodType, f.value, f.valueBasis]),
      [["Total Revenue", expectedPeriod, total, "restated"]], symbol + " " + periodType);
    const onlySupplemental = parseYahooFundamentalsResponse({ timeseries: { result: [disclosure] } },
      ["EQ2CG_" + periodType]);
    assert.deepEqual(onlySupplemental.map(f => [f.fieldName, f.value, f.valueBasis]),
      [["Total Revenue As Reported Supplemental", supplemental, "restated"]]);
    assert.throws(() => assertRevenueCoverage(onlySupplemental), /missing/);
    const both = parseYahooFundamentalsResponse({ timeseries: { result: [actual, disclosure] } },
      [...keys, "EQ2CG_" + periodType]);
    assert.deepEqual(both.map(f => f.value), [total, supplemental]);
  }

  const reported = {
    annualTotalRevenue: [
      { asOfDate: "2026-09-30", reportedValue: { raw: 0 }, currencyCode: "USD" },
    ],
  };
  const restated = {
    EQT07_12M: [
      { asOfDate: "2026-09-30", periodType: "12M", restatedValue: { raw: 99 }, currencyCode: "EUR" },
    ],
    EQT07_3M: [
      { asOfDate: "2026-09-30", periodType: "3M", restatedValue: { raw: 50 }, currencyCode: "USD" },
    ],
  };
  const requested = ["annualTotalRevenue", "quarterlyTotalRevenue"];
  const expect = [
    ["ANNUAL", 0, "USD", "reported"],
    ["QUARTERLY", 50, "USD", "restated"],
  ];
  for (const results of [
    [{ meta: {}, ...reported }, { meta: {}, ...restated }],
    [{ meta: {}, ...restated }, { meta: {}, ...reported }],
  ]) {
    const parsed = parseYahooFundamentalsResponse({ timeseries: { result: results } }, requested);
    assert.deepEqual(
      parsed
        .filter((x: any) => x.fieldName === "Total Revenue")
        .map((x: any) => [x.periodType, x.value, x.currency, x.valueBasis])
        .sort(),
      expect,
      "reported revenue wins regardless of response order, including a true zero"
    );
  }

  const invalidReported = {
    annualTotalRevenue: [
      { asOfDate: "2026-09-30", reportedValue: { raw: Number.NaN }, currencyCode: "USD" },
    ],
  };
  const fallback = parseYahooFundamentalsResponse(
    yahooFundamentalsResult({ ...invalidReported, ...restated }),
    ["annualTotalRevenue"]
  ).find((x: any) => x.periodType === "ANNUAL");
  assert.deepEqual(
    [fallback?.value, fallback?.currency, fallback?.valueBasis],
    [99, "EUR", "restated"],
    "a valid restatement fills a gap left by invalid reported revenue"
  );

  for (const [legacyKey, modernKey, code, wrongCode] of [
    ["annualTotalRevenue", "EQT07_12M", "12M", "3M"],
    ["quarterlyTotalRevenue", "EQT07_3M", "3M", "12M"],
  ]) {
    const valid = { asOfDate: "2025-12-31", periodType: code, currencyCode: "CNY" };
    for (const invalid of [
      { periodType: wrongCode }, { periodType: "TTM" }, { currencyCode: undefined }, { currencyCode: "  " },
    ]) {
      const legacy = { ...valid, ...invalid, reportedValue: { raw: 123 } };
      const modern = { ...valid, restatedValue: { raw: 999 } };
      const parse = (withFallback: boolean) => parseYahooFundamentalsResponse(yahooFundamentalsResult({
        [legacyKey]: [legacy], [modernKey]: withFallback ? [modern] : [],
      }), [legacyKey]);
      assert.deepEqual(parse(false), [], "invalid reported revenue cannot establish coverage");
      assert.deepEqual(parse(true).map((row) => [row.value, row.currency, row.valueBasis]),
        [[999, "CNY", "restated"]], "valid restatement fills an invalid legacy observation");
    }
  }

  const duplicateModern = [restated.EQT07_12M[0], { ...restated.EQT07_12M[0] }];
  assert.equal(
    parseYahooFundamentalsResponse(yahooFundamentalsResult({ EQT07_12M: duplicateModern }), ["annualTotalRevenue"]).length,
    1,
    "fully duplicated modern observations are deduplicated"
  );
  assert.throws(
    () => parseYahooFundamentalsResponse(
      yahooFundamentalsResult({
        EQT07_12M: [restated.EQT07_12M[0], { ...restated.EQT07_12M[0], restatedValue: { raw: 100 } }],
      }),
      ["annualTotalRevenue"]
    ),
    /conflicting/i,
    "same-key same-period different values are an upstream conflict"
  );
  assert.throws(
    () => parseYahooFundamentalsResponse(
      yahooFundamentalsResult({
        EQT07_12M: [restated.EQT07_12M[0], { ...restated.EQT07_12M[0], currencyCode: "CAD" }],
      }),
      ["annualTotalRevenue"]
    ),
    /conflicting/i,
    "same-key same-period different currencies are an upstream conflict"
  );

  const invalidModern = parseYahooFundamentalsResponse(
    yahooFundamentalsResult({
      EQT07_12M: [
        { asOfDate: "2026-09-30", periodType: "3M", restatedValue: { raw: 1 }, currencyCode: "USD" },
        { asOfDate: "2026-02-30", periodType: "12M", restatedValue: { raw: 2 }, currencyCode: "USD" },
        { asOfDate: "2026-09-30", periodType: "12M", restatedValue: { raw: Number.NaN }, currencyCode: "USD" },
        { asOfDate: "2026-09-30", periodType: "12M", restatedValue: { raw: 3 } },
        { asOfDate: "2026-09-30", periodType: "TTM", restatedValue: { raw: 4 }, currencyCode: "USD" },
      ],
    }),
    ["annualTotalRevenue"]
  );
  assert.deepEqual(invalidModern, [], "wrong period types, invalid dates/values, and missing currencies are rejected");

  console.log("  ok  reported wins independent of response order");
  console.log("  ok  revenue rejects malformed and conflicting restatements");
}

async function checkNewsLimits() {
  const symbol = "BRK B/&?";
  const requests: URL[] = [];
  const articles = (count: number) => Array.from({ length: count }, (_, i) => ({
    uuid: String.fromCharCode(97 + i),
    title: `Article ${i + 1}`,
    link: `https://example.test/${i + 1}`,
    publisher: "Fixture",
    providerPublishTime: 1760000000 + i,
    type: "STORY",
  }));
  const responses: unknown[] = [
    { news: articles(7) },
    { news: articles(2) },
    { news: [] },
    {},
    { news: "not-an-array" },
  ];
  await withYahooMock(async (agent) => {
    const pool = agent.get("https://query1.finance.yahoo.com");
    pool.intercept({
      path: (path: string) => path.startsWith("/v1/finance/search"),
      method: "GET",
    }).reply((opts: any) => {
      requests.push(new URL(String(opts.path), "https://query1.finance.yahoo.com"));
      return httpJsonReply(responses[requests.length - 1]);
    }).persist();

    assert.deepEqual(await fetchYahooNews(symbol, 0), [], "zero count returns an explicit empty result");
    assert.equal(requests.length, 0, "zero count must not issue a network request");

    const over = await fetchYahooNews(symbol, 3);
    assert.deepEqual(over.map((x) => x.id), ["a", "b", "c"], "oversized responses are capped locally");
    const short = await fetchYahooNews(symbol, 3);
    const empty = await fetchYahooNews(symbol, 3);
    assert.deepEqual([short.length, empty.length], [2, 0], "short and explicit empty responses remain valid");
    await assert.rejects(fetchYahooNews("BAD", 3), /news/i, "missing news structure is an upstream error");
    await assert.rejects(fetchYahooNews("BAD", 3), /news/i, "non-array news is an upstream error");

    assert.equal(requests.length, 5);
    for (const [index, url] of requests.entries()) {
      assert.equal(url.searchParams.get("q"), index < 3 ? symbol : "BAD", "symbol query is URL encoded losslessly");
      assert.equal(url.searchParams.get("newsCount"), "3", "Yahoo receives the supported newsCount parameter");
      assert.equal(url.searchParams.has("news_count"), false, "the ineffective news_count parameter is removed");
    }
  });
  console.log("  ok  news respects zero and requested cap");
}

async function checkNewsIdentity() {
  const malformed = [{}, null, "bad", { title: "No ID" }, { uuid: "x", title: " " },
    { title: "No key", id: {} }, { title: "No time", providerPublishTime: "invalid" }];
  await withYahooMock(async (agent) => {
    const pool = agent.get("https://query1.finance.yahoo.com");
    const path = (p: string) => p.startsWith("/v1/finance/search");
    for (const item of malformed) {
      pool.intercept({ path }).reply(200, { news: [{ uuid: "a", title: "Valid" }, item] });
      await assert.rejects(fetchYahooNews("BAD", 2), /yahoo news/i);
    }
    pool.intercept({ path }).reply(200, { news: [
      { id: 12, title: "Numeric" },
      { title: "Fallback", providerPublishTime: 1760000000 },
      {},
    ] });
    const valid = await fetchYahooNews("GOOD", 2);
    assert.deepEqual(valid.map((article) => article.id), ["12", "1760000000-Fallback"]);
  });
  console.log("  ok  malformed news cannot generate shared placeholder IDs");
}

function httpJsonReply(body: unknown) {
  return {
    statusCode: 200,
    data: JSON.stringify(body),
    responseOptions: { headers: { "content-type": "application/json" } },
  };
}

function checkCanaryAssertions() {
  const field = (
    statementType: "INCOME" | "BALANCE" | "CASHFLOW",
    periodType: "ANNUAL" | "QUARTERLY",
    fieldName: string,
    value: number,
    valueBasis?: "reported" | "restated" | "unknown"
  ) => ({
    statementType,
    periodType,
    periodEnd: "2026-09-30",
    fieldName,
    value,
    currency: "USD",
    source: "yahoo",
    ...(valueBasis ? { valueBasis } : {}),
  });
  const netIncome = field("INCOME", "ANNUAL", "Net Income", 10, "reported");
  const annualRevenue = field("INCOME", "ANNUAL", "Total Revenue", 100, "reported");
  assert.throws(
    () => assertRevenueCoverage([netIncome, annualRevenue]),
    /quarterlyTotalRevenue/,
    "canary rejects annual-only revenue"
  );
  assert.throws(
    () => assertRevenueCoverage([netIncome]),
    /annualTotalRevenue/,
    "net income cannot mask missing annual revenue"
  );
  assert.throws(
    () => assertRevenueCoverage([
      annualRevenue,
      field("INCOME", "QUARTERLY", "Total Revenue", 25, "unknown"),
    ]),
    /basis|quarterlyTotalRevenue/i,
    "unknown value basis is not complete revenue coverage"
  );
  assert.doesNotThrow(() => assertRevenueCoverage([
    annualRevenue,
    field("INCOME", "QUARTERLY", "Total Revenue", 25, "restated"),
  ]));

  const reference = [{
    ts: "2026-12-22T14:30:00Z",
    open: 1,
    high: 2,
    low: 0.5,
    close: 1.5,
    volume: 10,
    source: "yahoo",
  }, {
    ts: "2026-12-22T14:31:00Z",
    open: 1.5,
    high: 2,
    low: 1,
    close: 1.8,
    volume: 20,
    source: "yahoo",
  }];
  assert.throws(() => assertIntradayParity(reference, reference.slice(1)), /missing/i);
  assert.throws(() => assertIntradayParity([], []), /empty/i);
  assert.throws(
    () => assertIntradayParity(reference, [reference[0], reference[0]]),
    /duplicate/i,
    "duplicate actual timestamps are rejected"
  );
  assert.throws(
    () => assertIntradayParity([reference[0], reference[0]], reference),
    /duplicate/i,
    "duplicate independent-reference timestamps are rejected"
  );
  assert.throws(
    () => assertIntradayParity(reference, [reference[0], { ...reference[1], close: 1.9 }]),
    /mismatch|OHLCV/i,
    "same timestamp with different OHLCV is rejected"
  );
  assert.throws(
    () => assertIntradayParity(reference, [...reference, {
      ...reference[0], ts: "2026-12-22T14:32:00Z",
    }]),
    /extra/i,
    "extra actual timestamps are rejected"
  );
  assert.doesNotThrow(() => assertIntradayParity(reference, structuredClone(reference)));

  assert.throws(() => assertNewsLimit({ news: Array(7).fill({}) }, 3), /newsCount/i);
  assert.throws(() => assertNewsLimit({}, 3), /news/i);
  assert.throws(() => assertNewsLimit({ news: "bad" }, 3), /news/i);
  assert.doesNotThrow(() => assertNewsLimit({ news: [] }, 3));
  assert.doesNotThrow(() => assertNewsLimit({ news: [{}, {}, {}] }, 3));

  console.log("  ok  canary rejects partial data");
}

try {
  await checkMalformedPage();
  await checkSessionVolume();
  await checkIntradayPagination();
  checkRevenueSelection();
  await checkNewsLimits();
  await checkNewsIdentity();
  checkCanaryAssertions();
  console.log("Yahoo correctness regressions passed");
} catch (err) {
  console.error("Yahoo correctness regressions failed");
  throw err;
}
