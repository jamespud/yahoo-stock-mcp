// Deterministic Yahoo contract regressions. No real network or database access.
import assert from "node:assert/strict";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { assertIntradayParity, assertNewsLimit, assertRevenueCoverage } from "./yahoo-contracts.js";

delete process.env.YAHOO_STOCK_MCP_PROXY_URL;
process.env.YAHOO_STOCK_MCP_REQUEST_DELAY_MS = "0";

const { fetchYahooIntradayBars, fetchYahooNews, parseYahooFundamentalsResponse } = await import("../src/providers/yahoo.js");

const originalDispatcher = getGlobalDispatcher();

async function withYahooMock<T>(run: (agent: MockAgent) => Promise<T>): Promise<T> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  try {
    return await run(agent);
  } finally {
    await agent.close();
    setGlobalDispatcher(originalDispatcher);
  }
}

const INTERVALS = ["1m", "5m", "15m", "30m", "60m"] as const;
const SECONDS_PER_POINT = { "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "60m": 3600 } as const;

async function checkIntradayPagination() {
  const from = "2026-12-16";
  const to = "2026-12-23";
  const start = Date.UTC(2026, 11, 16) / 1000;
  const end = Date.UTC(2026, 11, 24) / 1000;
  const tail = Date.UTC(2026, 11, 22, 21) / 1000;

  for (const interval of INTERVALS) {
    await withYahooMock(async (agent) => {
      const pool = agent.get("https://query1.finance.yahoo.com");
      const pages: Array<[number, number]> = [];
      const expected = new Map<number, number>();
      const seconds = SECONDS_PER_POINT[interval];

      pool
        .intercept({
          path: (path: string) => path.startsWith("/v8/finance/chart/PAGE"),
          method: "GET",
        })
        .reply((opts: any) => {
          const url = new URL(String(opts.path), "https://query1.finance.yahoo.com");
          const lo = Number(url.searchParams.get("period1"));
          const hi = Number(url.searchParams.get("period2"));
          const pageIndex = pages.length;
          pages.push([lo, hi]);

          const emptyPage = interval === "1m" && pageIndex === 2;
          const points: Array<[number, number | null, number]> = emptyPage
            ? []
            : [
                [hi, 9001, 0],
                [lo + 60, 10 + pageIndex, 1],
                [lo - 1, 9002, 2],
                [lo + 62, null, 3],
                [lo + 60, 11 + pageIndex, 4],
                [tail, 5000 + pageIndex, 5],
              ];

          for (const [ts, close] of points) {
            if (Number.isSafeInteger(ts) && ts >= lo && ts < hi && close != null && Number.isFinite(close)) {
              expected.set(ts, close);
            }
          }

          const close = points.map((x) => x[1]);
          const body = {
            chart: {
              result: [
                {
                  meta: { symbol: "PAGE" },
                  timestamp: points.map((x) => x[0]),
                  indicators: {
                    quote: [
                      {
                        open: points.map((x, i) => (x[1] == null ? null : 1 + i)),
                        high: points.map((x, i) => (x[1] == null ? null : 2 + i)),
                        low: points.map((x, i) => (x[1] == null ? null : 3 + i)),
                        close,
                        volume: points.map((x, i) => (x[1] == null ? null : 100 + i)),
                      },
                    ],
                  },
                },
              ],
              error: null,
            },
          };
          return {
            statusCode: 200,
            data: JSON.stringify(body),
            responseOptions: { headers: { "content-type": "application/json" } },
          };
        })
        .persist();

      const bars = await fetchYahooIntradayBars("PAGE", interval, from, to);
      const expectedPages = Math.ceil((end - start) / (1500 * seconds));
      assert.equal(pages.length, expectedPages, `${interval} page count`);
      assert.deepEqual(
        pages.map(([lo]) => lo),
        [start, ...pages.slice(0, -1).map(([, hi]) => hi)],
        `${interval} page lower bounds advance by requested upper bounds`
      );
      assert.equal(pages.at(-1)?.[1], end, `${interval} final page uses exclusive next-day bound`);
      assert.deepEqual(
        bars.map((x) => [Date.parse(x.ts) / 1000, x.close]),
        [...expected.entries()].sort((a, b) => a[0] - b[0]),
        `${interval} bars are filtered, deduplicated, and sorted`
      );
    });
  }

  console.log("  ok  intraday advances by requested bounds");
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
  const reported = {
    annualTotalRevenue: [
      { asOfDate: "2026-09-30", reportedValue: { raw: 0 }, currencyCode: "USD" },
    ],
  };
  const restated = {
    EQ2CG_12M: [
      { asOfDate: "2026-09-30", periodType: "12M", restatedValue: { raw: 99 }, currencyCode: "EUR" },
    ],
    EQ2CG_3M: [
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

  const duplicateModern = [restated.EQ2CG_12M[0], { ...restated.EQ2CG_12M[0] }];
  assert.equal(
    parseYahooFundamentalsResponse(yahooFundamentalsResult({ EQ2CG_12M: duplicateModern }), ["annualTotalRevenue"]).length,
    1,
    "fully duplicated modern observations are deduplicated"
  );
  assert.throws(
    () => parseYahooFundamentalsResponse(
      yahooFundamentalsResult({
        EQ2CG_12M: [restated.EQ2CG_12M[0], { ...restated.EQ2CG_12M[0], restatedValue: { raw: 100 } }],
      }),
      ["annualTotalRevenue"]
    ),
    /conflicting/i,
    "same-key same-period different values are an upstream conflict"
  );
  assert.throws(
    () => parseYahooFundamentalsResponse(
      yahooFundamentalsResult({
        EQ2CG_12M: [restated.EQ2CG_12M[0], { ...restated.EQ2CG_12M[0], currencyCode: "CAD" }],
      }),
      ["annualTotalRevenue"]
    ),
    /conflicting/i,
    "same-key same-period different currencies are an upstream conflict"
  );

  const invalidModern = parseYahooFundamentalsResponse(
    yahooFundamentalsResult({
      EQ2CG_12M: [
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
  await checkIntradayPagination();
  checkRevenueSelection();
  await checkNewsLimits();
  checkCanaryAssertions();
  console.log("Yahoo correctness regressions passed");
} catch (err) {
  console.error("Yahoo correctness regressions failed");
  throw err;
}
