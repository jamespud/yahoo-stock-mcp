// Deterministic Yahoo contract regressions. No real network or database access.
import assert from "node:assert/strict";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";

delete process.env.YAHOO_STOCK_MCP_PROXY_URL;
process.env.YAHOO_STOCK_MCP_REQUEST_DELAY_MS = "0";

const { fetchYahooIntradayBars } = await import("../src/providers/yahoo.js");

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

try {
  await checkIntradayPagination();
  console.log("Yahoo correctness regressions passed");
} catch (err) {
  console.error("Yahoo correctness regressions failed");
  throw err;
}
