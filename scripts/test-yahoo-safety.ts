import { Response } from "undici";
import assert from "node:assert/strict";
import test from "node:test";
import { makeTask, type YahooRequestSpec } from "../src/providers/yahoo-contracts.js";
import { captureYahooStreamWindow, streamCaptureRecord, type StreamSocket } from "../src/providers/yahoo-stream.js";
import { flattenResponseText, redactHeaderPreview, YahooCaptureTransport } from "../src/providers/yahoo-transport.js";

const host = "query1.finance.yahoo.com";
const search = "/v1/finance/search";
const now = Date.UTC(2026, 11, 23);
function task(request: Partial<YahooRequestSpec> = {}) {
  return makeTask({
    dataset: "quote", scopeKey: "symbol:AAPL", variant: "test",
    request: { host, method: "GET", path: search, ...request },
  });
}
const quote = task({ path: "/v7/finance/quote" });
const post = task({ method: "POST", path: "/v1/finance/screener", body: { size: 1 } });
const cookie = () => new Response("", { status: 404, headers: { "set-cookie": "A=cookieValue; Path=/" } });
const crumb = () => new Response("crumbValue");
const redirect = (location: string) => new Response(null, { status: 307, headers: { location } });

function playback(...responses: (Response | Error)[]) {
  const sent: string[] = [];
  const waits: number[] = [];
  const transport = new YahooCaptureTransport({
    now: () => now,
    sleep: async ms => { waits.push(ms); },
    fetcher: async (url) => {
      sent.push(url);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response ?? new Response("{}");
    },
  });
  return { transport, sent, waits };
}

test("a registered POST cannot redirect even within the same origin", async () => {
  const { transport, sent } = playback(cookie(), crumb(), redirect("/other"));
  await assert.rejects(transport.capture(post), /redirect/i);
  assert.equal(sent.length, 3);
});

for (const location of [
  "/other", "/v1/finance/%64elete", "/v1/finance/login", "/v1/finance/orders",
  "https://query2.finance.yahoo.com/v1/finance/search",
  "https://user:pass@query1.finance.yahoo.com/v1/finance/search",
  "https://query1.finance.yahoo.com:444/v1/finance/search",
]) {
  test(`GET rechecks the second redirect to ${location}`, async () => {
    const { transport, sent } = playback(redirect("/v1/finance/lookup"), redirect(location));
    await assert.rejects(transport.capture(task({ allowRedirectHosts: ["query2.finance.yahoo.com"] })), /redirect/i);
    assert.equal(sent.length, 2);
  });
}

test("initial unsafe requests fail before acquiring credentials", async () => {
  for (const request of [
    { path: "/v1/finance/%256dutation" },
    { method: "DELETE" as "GET" },
    { ...post.request, host: "finance.yahoo.com" },
    { ...post.request, purpose: "discovery-page" as const },
  ]) {
    const { transport, sent } = playback(cookie(), crumb());
    await assert.rejects(transport.capture(task(request)));
    assert.equal(sent.length, 0);
  }
});

for (const [dataset, path] of [
  ["chart", "/v8/finance/chart/EDIT"],
  ["options", "/v7/finance/options/ADS.DE"],
  ["summary", "/v10/finance/quoteSummary/EDIT"],
  ["extensions", "/v7/finance/download/ADS.DE"],
  ["peers", "/v6/finance/recommendationsbysymbol/EDIT"],
  ["statements", "/ws/fundamentals-timeseries/v1/finance/timeseries/ADS.DE"],
  ["series", "/ws/fundamentals-timeseries/v1/finance/timeseries/EDIT"],
  ["discovery-page", "/quote/EDIT/"],
  ["discovery-page", "/quote/ADS.DE/financials/"],
]) {
  test(`symbol scope permits ${path} on the typed ${dataset} route`, async () => {
    const page = dataset === "discovery-page";
    const request: YahooRequestSpec = page
      ? { host: "finance.yahoo.com", method: "GET", path, purpose: "discovery-page" }
      : { host, method: "GET", path };
    const { transport, sent } = playback(...(["summary", "extensions", "peers", "options"].includes(dataset)
      ? [cookie(), crumb()] : []));
    const capture = await transport.capture(makeTask({
      dataset, scopeKey: path.includes("EDIT") ? "symbol:EDIT" : "symbol:ADS.DE", variant: "test", request,
    }));
    assert.equal(capture.status, 200);
    assert.equal(new URL(sent.at(-1)!).pathname, path);
  });
}

test("a ticker cannot exempt arbitrary routes, mismatched scopes, dynamic requests or redirects", async () => {
  const path = "/v8/finance/chart/EDIT";
  const chart = makeTask({ dataset: "chart", scopeKey: "symbol:EDIT", variant: "test", request: { host, method: "GET", path } });
  for (const unsafe of [
    { ...chart, scopeKey: "symbol:AAPL" },
    { ...chart, dataset: "dynamic" },
    { ...chart, dynamic: true },
    ...["/v1/finance/EDIT", path + "/delete", path + "%2Fsafe", path + ";save", "/v8/finance/chart/%45DIT"]
      .map(path => ({ ...chart, request: { ...chart.request, path } })),
  ]) {
    const { transport, sent } = playback();
    await assert.rejects(transport.capture(unsafe, { dynamic: false }), /read-only/);
    assert.equal(sent.length, 0);
  }
  const { transport, sent } = playback(redirect(path));
  await assert.rejects(transport.capture(chart, { dynamic: true }), /read-only/);
  await assert.rejects(transport.capture({ ...chart, request: { ...chart.request, path: search } }), /redirect/);
  assert.equal(sent.length, 1);
});

const secretKeys = {
  "https://example.com/?crumb=MARKER_A": "MARKER_VALUE",
  "https://example.com/?%63rumb=MARKER_B": "MARKER_VALUE",
  "Bearer MARKER_C": "MARKER_VALUE",
  "[REDACTED]": "ordinary",
  "[REDACTED]#1": "preserved",
};

test("credential-bearing JSON keys cannot leak into bodies, redacted paths or leaf pointers or collide", async () => {
  const body = { "a/b": [secretKeys] };
  const { transport } = playback(cookie(), crumb(), new Response(JSON.stringify(body)));
  const capture = await transport.capture(task({ ...post.request, body }));
  assert.doesNotMatch(JSON.stringify(capture), /MARKER/);
  assert.equal(capture.body, capture.bodyText);
  const row = JSON.parse(capture.bodyText)["a/b"][0];
  assert.equal(row["[REDACTED]"], "ordinary");
  assert.equal(row["[REDACTED]#1"], "preserved");
  assert.equal(Object.keys(row).length, 5);
  assert.equal(new Set(capture.leaves.map(l => l.pointer)).size, 5);
  assert.equal(capture.redactedPaths.length, 3);
  for (const pointer of capture.redactedPaths) {
    assert.match(pointer, /^\/a~1b\/0\//);
    assert.equal(capture.leaves.find(l => l.pointer === pointer)?.text, "[REDACTED]");
  }
});

test("query keys with credentials are masked without overwriting other parameters", async () => {
  const { transport } = playback();
  const { query } = await transport.capture(task({ query: secretKeys }));
  assert.doesNotMatch(JSON.stringify(query), /MARKER/);
  assert.equal(query["[REDACTED]"], "ordinary");
  assert.equal(query["[REDACTED]#1"], "preserved");
  assert.equal(Object.values(query).filter(value => value === "[REDACTED]").length, 3);
});

test("an encoded credential field name still protects its value", () => {
  const capture = flattenResponseText('{"%63rumb":"MARKER","change%":0.01}', "application/json");
  assert.doesNotMatch(JSON.stringify(capture), /MARKER/);
  assert.equal(JSON.parse(capture.bodyText)["change%"], 0.01);
});

test("capture metadata, nested JSON, URLs and leaves share redaction", async () => {
  const { transport } = playback(cookie(), crumb(), new Response(
    '{"rows":[{"accessToken":"MARKER","api_key":"MARKER","price":9007199254740993,"url":"/?token=MARKER"}]}'
  ));
  const capture = await transport.capture(task({
    ...post.request, query: { csrfToken: "MARKER" }, body: { nested: { sessionId: "MARKER" }, size: 5 },
  }));
  assert.doesNotMatch(JSON.stringify(capture), /MARKER|crumbValue|cookieValue/);
  assert.equal(capture.leaves.find(l => l.pointer === "/rows/0/price")?.text, "9007199254740993");
  assert.ok(capture.redactedPaths.includes("/rows/0/accessToken"));
  assert.equal(JSON.parse(capture.body!).size, 5);
});

test("opaque bodies, malformed JSON and header previews hide credentials", () => {
  for (const text of [
    'token=MARKER&symbol=AAPL', 'Authorization: Bearer MARKER', 'Cookie: A=1; B=MARKER',
    '{"token":"MARKER"', 'url?access_token=MARKER', "password: 'some MARKER'",
  ]) {
    const capture = flattenResponseText(text, "text/plain");
    assert.doesNotMatch(JSON.stringify(capture), /MARKER/);
    assert.deepEqual(capture.redactedPaths, [""]);
  }
  assert.doesNotMatch(redactHeaderPreview(new Headers({ "x-api-key": "MARKER", location: "/?crumb=MARKER" })), /MARKER/);
  assert.equal(flattenResponseText("symbol,price\nAAPL,123", "text/csv").bodyText, "symbol,price\nAAPL,123");
});

test("page and script bodies remain available for ephemeral discovery", async () => {
  for (const purpose of ["discovery-page", "discovery-asset"] as const) {
    const source = '<script src="https://s.yimg.com/a.js"></script> token=MARKER "/v1/finance/search"';
    const { transport } = playback(new Response(source));
    const capture = await transport.capture(task({
      purpose, host: "finance.yahoo.com", path: purpose === "discovery-page" ? "/" : "/a.js", persistBody: false,
    }));
    assert.match(capture.bodyText, /s\.yimg\.com\/a\.js/);
    assert.match(capture.bodyText, /\/v1\/finance\/search/);
    assert.deepEqual(capture.leaves, []);
  }
});

test("upstream errors never publish arbitrary response previews or exception details", async () => {
  const { transport } = playback(...[1, 2, 3].map(() => new Response("MARKER", { status: 503 })));
  const failure = await transport.capture(task());
  assert.match(failure.error!, /503/);
  assert.doesNotMatch(JSON.stringify(failure), /MARKER/);
  const offline = new YahooCaptureTransport({ maxRetries: 0, fetcher: async () => { throw new Error("MARKER"); } });
  assert.doesNotMatch(JSON.stringify(await offline.capture(task())), /MARKER/);
  await assert.rejects(offline.capture(quote), e => !String(e).includes("MARKER"));
});

test("budget exhaustion is rethrown at quote, redirect and retry boundaries", async () => {
  for (const responses of [[cookie(), crumb()], [redirect(search)], [new Response("", { status: 500 })]]) {
    const limit = responses.length;
    const { transport, sent } = playback(...responses);
    const error = new Error("YAHOO_REQUEST_BUDGET_EXHAUSTED");
    let checks = 0;
    transport.beforeRequest = () => { if (++checks > limit) throw error; };
    await assert.rejects(transport.capture(limit === 2 ? quote : task()), e => e === error);
    assert.equal(checks, limit + 1);
    assert.equal(sent.length, limit);
    assert.equal(transport.requestsUsed, limit);
  }
});

for (const stage of ["cookie", "crumb"]) {
  const prefix = () => stage === "cookie" ? [] : [cookie()];
  const preceding = stage === "cookie" ? 0 : 1;
  const unavailable = () => new Response("MARKER", { status: 503 });
  test(`${stage} retries network failures and 5xx in place, charging each send`, async () => {
    const { transport, sent, waits } = playback(...prefix(), new Error("MARKER"), unavailable(),
      ...(stage === "cookie" ? [cookie()] : []), crumb(), new Response('{"price":42}'));
    let checks = 0;
    transport.beforeRequest = () => { checks++; };
    const result = await transport.capture(quote);
    assert.equal(result.bodyText, '{"price":42}');
    assert.equal(checks, 5);
    assert.equal(transport.requestsUsed, 5);
    assert.deepEqual(waits, [250, 500]);
    assert.deepEqual(sent.map(url => new URL(url).hostname), [
      "fc.yahoo.com", ...Array(2).fill(stage === "cookie" ? "fc.yahoo.com" : "query2.finance.yahoo.com"),
      "query2.finance.yahoo.com", host,
    ]);
    assert.equal(new URL(sent[4]).searchParams.get("crumb"), "crumbValue");
  });

  test(`${stage} stops at the retry limit and does not expose upstream errors`, async () => {
    const { transport, waits, sent } = playback(...prefix(), unavailable(), unavailable(), new Error("MARKER"));
    await assert.rejects(transport.capture(quote), /Yahoo network request failed$/);
    assert.equal(sent.length, preceding + 3);
    assert.deepEqual(waits, [250, 500]);
  });

  test(`${stage} stops on a final 5xx, redirect or 429 after a transient error`, async () => {
    for (const [last, expected] of [
      [unavailable(), /HTTP 503/],
      [redirect(search), /HTTP 307/],
      [new Response(null, { status: 429, headers: { "retry-after": "3" } }), { retryAfterMs: 3000 }],
    ] as const) {
      const { transport, sent } = playback(...prefix(), unavailable(), unavailable(), last);
      await assert.rejects(transport.capture(quote), expected);
      assert.equal(sent.length, preceding + 3);
    }
  });

  test(`${stage} retry respects budget exhaustion and cancellation during backoff`, async () => {
    const { transport, sent } = playback(...prefix(), unavailable());
    const exhausted = new Error("YAHOO_REQUEST_BUDGET_EXHAUSTED");
    transport.beforeRequest = () => { if (transport.requestsUsed > preceding) throw exhausted; };
    await assert.rejects(transport.capture(quote), e => e === exhausted);
    assert.equal(sent.length, preceding + 1);
    assert.equal(transport.requestsUsed, sent.length);

    const controller = new AbortController();
    const pending = prefix();
    const cancelled = new YahooCaptureTransport({
      fetcher: async () => pending.shift() ?? unavailable(),
      sleep: async () => controller.abort(),
    });
    cancelled.signal = controller.signal;
    await assert.rejects(cancelled.capture(quote), e => e === controller.signal.reason);
    assert.equal(cancelled.requestsUsed, preceding + 1);
  });
}

for (const [stage, preceding] of [["cookie", 0], ["crumb", 1], ["business", 2]] as const) {
  test(`429 during ${stage} preserves full delay and never resends`, async () => {
    const header = preceding === 1 ? new Date(now + 90_000).toUTCString() : "90";
    const { transport, sent } = playback(...[cookie(), crumb()].slice(0, preceding),
      new Response("MARKER", { status: 429, headers: { "retry-after": header } }));
    await assert.rejects(transport.capture(quote), e => e instanceof Error && "retryAfterMs" in e &&
      e.retryAfterMs === 90_000 && /429/.test(e.message) && !e.message.includes("MARKER"));
    assert.equal(sent.length, preceding + 1);
  });

  test(`abort reaches in-flight ${stage} without retries`, async () => {
    const controller = new AbortController();
    let calls = 0;
    let aborted = false;
    const transport = new YahooCaptureTransport({
      fetcher: async (_, init) => {
        if (calls++ < preceding) return calls === 1 ? cookie() : crumb();
        controller.abort();
        aborted = Boolean(init?.signal?.aborted);
        return new Response("{}");
      },
    });
    transport.signal = controller.signal;
    await assert.rejects(transport.capture(quote), e => e === controller.signal.reason);
    assert.equal(aborted, true);
    assert.equal(calls, preceding + 1);
  });
}

test("abort interrupts backoff and pre-aborted captures consume no budget", async () => {
  const controller = new AbortController();
  const transport = new YahooCaptureTransport({
    fetcher: async () => new Response("", { status: 503 }),
    sleep: () => {
      queueMicrotask(() => controller.abort());
      return new Promise(resolve => setTimeout(resolve, 50));
    },
  });
  transport.signal = controller.signal;
  await assert.rejects(transport.capture(task()), e => e === controller.signal.reason);
  await assert.rejects(transport.capture(quote), e => e === controller.signal.reason);
  assert.equal(transport.requestsUsed, 1);
});

function pricing(id: string, price?: number) {
  const bytes = Buffer.from([10, id.length, ...Buffer.from(id)]);
  if (price == null) return bytes.toString("base64");
  const value = Buffer.alloc(5);
  value[0] = 21;
  value.writeFloatLE(price, 1);
  return Buffer.concat([bytes, value]).toString("base64");
}

function openWindow() {
  const controller = new AbortController();
  let time = now;
  const socket: StreamSocket = {
    readyState: 1, onopen: null, onclose: null, onmessage: null, onerror: null,
    send() {}, close() { this.readyState = 3; },
  };
  const result = captureYahooStreamWindow("AAPL", {
    seconds: 10, now: () => time, createSocket: () => socket, signal: controller.signal,
  });
  socket.onopen!({});
  time += 2000;
  return { socket, result, controller };
}

for (const [type, message] of [
  ["heartbeat", ""], ["pricing", ""], ["pricing", pricing("MSFT", 5)],
  ["pricing", pricing("AAPL")], ["pricing", pricing("AAPL", NaN)],
  ["pricing", pricing("AAPL", Infinity)], ["pricing", pricing("AAPL", 0)],
  ["pricing", pricing("AAPL", 5) + "!"],
]) {
  test(`invalid or unrelated frame cannot verify a window: ${type} ${message}`, async () => {
    const { socket, result } = openWindow();
    socket.onmessage!({ data: JSON.stringify({ type, message }) });
    socket.onclose!({ code: 1006 });
    const window = await result;
    assert.equal(window.verified, false);
    assert.equal(window.frames.length, 1);
  });
}

test("early close retains real pricing and reports the unobserved remainder exactly once", async () => {
  const { socket, result } = openWindow();
  const data = JSON.stringify({ type: "pricing", message: pricing("AAPL", 5) });
  socket.onmessage!({ data });
  socket.onclose!({ code: 1006, reason: "token=MARKER" });
  const window = await result;
  socket.onmessage?.({ data });
  assert.equal(window.verified, true);
  assert.equal(window.gaps.length, 1);
  assert.equal(window.gaps[0].from, "2026-12-23T00:00:02.000Z");
  assert.equal(window.gaps[0].to, "2026-12-23T00:00:10.000Z");
  assert.equal(window.frames.length, 1);
  assert.doesNotMatch(JSON.stringify(window), /MARKER/);
  assert.equal((await streamCaptureRecord("AAPL", window, "key", "symbol:AAPL", "test")).status, 206);
});

test("abort closes the socket and cannot produce a complete capture", async () => {
  const { socket, result, controller } = openWindow();
  socket.onmessage!({ data: JSON.stringify({ type: "pricing", message: pricing("AAPL", 5) }) });
  controller.abort();
  const window = await result;
  assert.equal(socket.readyState, 3);
  assert.equal(window.closeReason, "aborted");
  assert.equal((await streamCaptureRecord("AAPL", window, "key", "symbol:AAPL", "test")).status, 206);
});

test("stream errors do not echo raw input, handshake or proxy credentials", async () => {
  const { socket, result } = openWindow();
  socket.onmessage!({ data: "MARKER" });
  socket.onerror!({ message: "MARKER" });
  socket.onclose!({ code: 1006 });
  const window = await result;
  assert.doesNotMatch(JSON.stringify(window), /MARKER/);
  const failed = await captureYahooStreamWindow("AAPL", {
    seconds: 10, now: () => now, createSocket: () => { throw new Error("MARKER"); },
  });
  assert.doesNotMatch(JSON.stringify(failed), /MARKER/);
  assert.equal(failed.gaps[0].from, "2026-12-23T00:00:00.000Z");
  assert.equal(failed.gaps[0].to, "2026-12-23T00:00:10.000Z");
});

test("capture verifies the requested symbol even when handed an inconsistent window", async () => {
  const { socket, result } = openWindow();
  socket.onmessage!({ data: JSON.stringify({ type: "pricing", message: pricing("AAPL", 5) }) });
  socket.onclose!({ code: 1006 });
  const window = { ...await result, gaps: [], closeReason: "window-elapsed" };
  assert.equal((await streamCaptureRecord("AAPL", window, "key", "symbol:AAPL", "test")).status, 200);
  const wrong = await streamCaptureRecord("MSFT", window, "key", "symbol:MSFT", "test");
  assert.equal(wrong.status, 206);
  assert.equal(JSON.parse(wrong.bodyText).verified, false);
});

test("retain business terms while redacting credentials and session fields", () => {
  const result = flattenResponseText(JSON.stringify({
    sector: "Basic Materials", metric: "Basic EPS", session: "MARKER", auth: "MARKER",
    endpoint: "https://user:MARKER@proxy.example/",
  }), "application/json");
  assert.equal(JSON.parse(result.bodyText).sector, "Basic Materials");
  assert.equal(JSON.parse(result.bodyText).metric, "Basic EPS");
  assert.doesNotMatch(JSON.stringify(result), /MARKER/);
});

test("encoded traversal cannot escape the finance prefix on redirect", async () => {
  const { transport, sent } = playback(redirect("/v1/finance/search%2F..%2F..%2Fother"));
  await assert.rejects(transport.capture(task()), /redirect/);
  assert.equal(sent.length, 1);
});

test("typed series children keep a validated ticker through retries and backfill", async () => {
  const { seriesTasks } = await import("../src/providers/yahoo-catalog.js");
  for (const symbol of ["EDIT", "ADS.DE"]) {
    const { transport } = playback();
    for (const variant of ["history:1", "new:abc", "probe:EQT07_12M"]) {
      const [child] = seriesTasks(symbol, ["EQT07_12M"], now, variant, "parent");
      assert.equal((await transport.capture(child)).status, 200);
    }
  }
});
