import { Agent, fetch, ProxyAgent, type RequestInit, type Response } from "undici";
import { createHash, randomUUID } from "node:crypto";
import { unescape as decodeQueryComponent } from "node:querystring";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../config.js";
import { applyRateLimit, type httpFetch } from "./http.js";
import { YAHOO_DISCOVERY_SEEDS } from "./yahoo-catalog.js";
import {
  canonicalQuery,
  isAllowedYahooHost,
  jsonPointerEscape,
  makeTask,
  stableRequestKey,
  type Capture,
  type HttpMethod,
  type Leaf,
  type YahooRequestSpec,
  type YahooTask,
} from "./yahoo-contracts.js";

export type JsonNode =
  | { kind: "object"; entries: Array<{ key: string; value: JsonNode }> }
  | { kind: "array"; items: JsonNode[] }
  | { kind: "string"; value: string }
  | { kind: "number"; raw: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "null" };

const SENSITIVE_KEY_RE = /\b(?:auth|session)\b|crumb|cookie|token|authorization|password|passwd|secret|session[-_]?id|[cx]srf|api[-_]?key|access[-_]?key|auth[-_]?key|credential/i;
const SENSITIVE_TEXT_RE = new RegExp(
  "(?:" + SENSITIVE_KEY_RE.source + ")[\\w.-]*[\"']?\\s*(?:[:=]|%3[ad])|\\bBearer\\s+\\S+|https?://[^/\\s@]+@", "i"
);
const REDACTED = "[REDACTED]";

// Opaque text has no reliable boundary for a credential (e.g. a Cookie header).
// Keep ordinary CSV and text intact, but never guess where a secret ends.
export function hasSensitiveText(value: string): boolean {
  return SENSITIVE_TEXT_RE.test(value);
}

function safeText(value: string): string {
  return hasSensitiveText(value) ? REDACTED : value;
}

// Reserve real sibling names first so generated names never overwrite a field,
// even when an upstream object already uses the redaction marker.
function keySanitizer(keys: string[]) {
  const reserved = new Set(keys);
  let index = 0;
  return (key: string) => {
    const decoded = key.includes("%") ? decodeQueryComponent(key) : "";
    const hideKey = hasSensitiveText(key) || (decoded && hasSensitiveText(decoded));
    if (!hideKey) {
      return { key, sensitive: SENSITIVE_KEY_RE.test(key) || SENSITIVE_KEY_RE.test(decoded) };
    }
    let replacement: string;
    do { replacement = `${REDACTED}#${++index}`; } while (reserved.has(replacement));
    return { key: replacement, sensitive: true };
  };
}

const READ_ONLY_POST_PATHS = new Set(["/v1/finance/screener", "/v1/finance/visualization"]);

export class ExactJsonParser {
  private i = 0;

  constructor(private readonly text: string) {}

  parse(): JsonNode {
    this.ws();
    const node = this.value();
    this.ws();
    if (this.i !== this.text.length) this.fail("trailing characters");
    return node;
  }

  private fail(message: string): never {
    throw new Error(`exact JSON parse error at ${this.i}: ${message}`);
  }

  private ws(): void {
    while (this.i < this.text.length && /[\t\n\r ]/.test(this.text[this.i])) this.i++;
  }

  private value(): JsonNode {
    this.ws();
    const ch = this.text[this.i];
    if (ch === "{") return this.object();
    if (ch === "[") return this.array();
    if (ch === '"') return { kind: "string", value: this.string() };
    if (ch === "t" && this.text.slice(this.i, this.i + 4) === "true") {
      this.i += 4;
      return { kind: "boolean", value: true };
    }
    if (ch === "f" && this.text.slice(this.i, this.i + 5) === "false") {
      this.i += 5;
      return { kind: "boolean", value: false };
    }
    if (ch === "n" && this.text.slice(this.i, this.i + 4) === "null") {
      this.i += 4;
      return { kind: "null" };
    }
    return { kind: "number", raw: this.number() };
  }

  private object(): JsonNode {
    this.i++;
    this.ws();
    const entries: Array<{ key: string; value: JsonNode }> = [];
    if (this.text[this.i] === "}") {
      this.i++;
      return { kind: "object", entries };
    }
    while (true) {
      this.ws();
      if (this.text[this.i] !== '"') this.fail("object key must be a string");
      const key = this.string();
      this.ws();
      if (this.text[this.i++] !== ":") this.fail("missing colon");
      const value = this.value();
      entries.push({ key, value });
      this.ws();
      const sep = this.text[this.i++];
      if (sep === "}") break;
      if (sep !== ",") this.fail("expected comma or closing brace");
    }
    return { kind: "object", entries };
  }

  private array(): JsonNode {
    this.i++;
    this.ws();
    const items: JsonNode[] = [];
    if (this.text[this.i] === "]") {
      this.i++;
      return { kind: "array", items };
    }
    while (true) {
      items.push(this.value());
      this.ws();
      const sep = this.text[this.i++];
      if (sep === "]") break;
      if (sep !== ",") this.fail("expected comma or closing bracket");
    }
    return { kind: "array", items };
  }

  private string(): string {
    const start = this.i;
    if (this.text[this.i++] !== '"') this.fail("expected quote");
    while (this.i < this.text.length) {
      const ch = this.text[this.i++];
      if (ch === '"') {
        return JSON.parse(this.text.slice(start, this.i)) as string;
      }
      if (ch === "\\") {
        if (this.i >= this.text.length) this.fail("unterminated escape");
        this.i++;
      } else if (ch.charCodeAt(0) < 0x20) {
        this.fail("control character in string");
      }
    }
    this.fail("unterminated string");
  }

  private number(): string {
    const re = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    re.lastIndex = this.i;
    const match = re.exec(this.text);
    if (!match) this.fail("invalid value");
    this.i = re.lastIndex;
    return match[0];
  }
}

export function parseJsonExact(text: string): JsonNode {
  return new ExactJsonParser(text).parse();
}

export function serializeJsonExact(node: JsonNode): string {
  switch (node.kind) {
    case "null": return "null";
    case "boolean": return node.value ? "true" : "false";
    case "number": return node.raw;
    case "string": return JSON.stringify(node.value);
    case "array": return `[${node.items.map(serializeJsonExact).join(",")}]`;
    case "object":
      return `{${node.entries.map(({ key, value }) => `${JSON.stringify(key)}:${serializeJsonExact(value)}`).join(",")}}`;
  }
}

export function redactJsonNode(node: JsonNode, pointer = "", paths: string[] = []): JsonNode {
  if (node.kind === "object") {
    const sanitizeKey = keySanitizer(node.entries.map(entry => entry.key));
    return {
      kind: "object",
      entries: node.entries.map(({ key: original, value }) => {
        const { key, sensitive } = sanitizeKey(original);
        const next = `${pointer}/${jsonPointerEscape(key)}`;
        if (sensitive) {
          paths.push(next);
          return { key, value: { kind: "string", value: REDACTED } };
        }
        return { key, value: redactJsonNode(value, next, paths) };
      }),
    };
  }
  if (node.kind === "array") {
    return { kind: "array", items: node.items.map((value, i) => redactJsonNode(value, `${pointer}/${i}`, paths)) };
  }
  if (node.kind === "string" && safeText(node.value) !== node.value) {
    paths.push(pointer);
    return { kind: "string", value: REDACTED };
  }
  return node;
}

export function flattenJsonNode(node: JsonNode, pointer = "", out: Leaf[] = []): Leaf[] {
  if (node.kind === "object") {
    if (node.entries.length === 0) {
      out.push({ pointer, type: "object", text: null });
      return out;
    }
    for (const { key, value } of node.entries) {
      flattenJsonNode(value, `${pointer}/${jsonPointerEscape(key)}`, out);
    }
    return out;
  }
  if (node.kind === "array") {
    if (node.items.length === 0) {
      out.push({ pointer, type: "array", text: null });
      return out;
    }
    node.items.forEach((value, i) => flattenJsonNode(value, `${pointer}/${i}`, out));
    return out;
  }
  if (node.kind === "null") {
    out.push({ pointer, type: "null", text: null });
  } else if (node.kind === "number") {
    out.push({ pointer, type: "number", text: node.raw });
  } else if (node.kind === "boolean") {
    out.push({ pointer, type: "boolean", text: node.value ? "true" : "false" });
  } else {
    out.push({ pointer, type: "string", text: node.value });
  }
  return out;
}

export interface FlattenedCapture {
  bodyText: string;
  leaves: Leaf[];
  redactedPaths: string[];
  contentType: string;
  parsed: boolean;
}

export function flattenResponseText(text: string, contentType: string): FlattenedCapture {
  contentType = safeText(contentType);
  const lower = contentType.toLowerCase();
  const looksJson = lower.includes("json") || /^\s*[\[{]/.test(text);
  if (looksJson && text.trim() !== "") {
    try {
      const parsed = parseJsonExact(text);
      const redactedPaths: string[] = [];
      const safeNode = redactJsonNode(parsed, "", redactedPaths);
      const bodyText = serializeJsonExact(safeNode);
      return {
        bodyText,
        leaves: flattenJsonNode(safeNode),
        redactedPaths: [...new Set(redactedPaths)].sort(),
        contentType: contentType || "application/json",
        parsed: true,
      };
    } catch {
      // Fall through: malformed/HTML-like bodies remain opaque text with an explicit leaf.
    }
  }
  const bodyText = safeText(text);
  return {
    bodyText,
    leaves: [{ pointer: "", type: "string", text: bodyText }],
    redactedPaths: bodyText === text ? [] : [""],
    contentType: contentType || "text/plain",
    parsed: false,
  };
}

export function sanitizeYahooQuery(query: YahooRequestSpec["query"]): Record<string, string> {
  const params = canonicalQuery(query);
  const sanitizeKey = keySanitizer(Object.keys(params));
  return Object.fromEntries(Object.entries(params).map(([original, value]) => {
    const { key, sensitive } = sanitizeKey(original);
    return [key, sensitive ? REDACTED : safeText(value)];
  }));
}

export function sanitizeYahooBody(body: unknown): string | null {
  if (body == null) return null;
  return serializeJsonExact(redactJsonNode(parseJsonExact(JSON.stringify(body))));
}

function buildUrl(spec: YahooRequestSpec, crumb?: string): string {
  const url = new URL(`https://${spec.host}${spec.path.startsWith("/") ? spec.path : `/${spec.path}`}`);
  for (const [k, v] of Object.entries(canonicalQuery(spec.query))) {
    if (k === "crumb") continue;
    url.searchParams.set(k, v);
  }
  if (crumb) url.searchParams.set("crumb", crumb);
  return url.toString();
}

function requiresCrumb(host: string, path: string): boolean {
  if (!host.startsWith("query1.finance.yahoo.com") && !host.startsWith("query2.finance.yahoo.com")) return false;
  if (
    path.startsWith("/v8/finance/chart/") ||
    path.startsWith("/v1/finance/search") ||
    path.startsWith("/v1/finance/lookup") ||
    path.startsWith("/v1/finance/trending/") ||
    path.startsWith("/v6/finance/quote/marketSummary") ||
    path.startsWith("/v6/finance/markettime") ||
    path.startsWith("/ws/fundamentals-timeseries/")
  ) return false;
  return true;
}

const BLOCKED_ROUTE = /(?:^|\/)(?:accounts?|login|logout|signin|signout|subscribe|subscription|orders?|trade|trading|buy|sell|watchlist|portfolio|delete|remove|update|create|save|edit|write|mutate|mutation|oauth|consent|privacy|cookies?|collect|telemetry|beacon|ads?|pixel|track|graphql)(?:[./;_-]|$)/i;

export function isReadableAsset(pathname: string): boolean {
  try {
    const path = decodeURIComponent(pathname);
    return /\.m?js$/i.test(path) && !BLOCKED_ROUTE.test(path) && !/[%\\?#\x00-\x1f]|\/{2}/.test(path);
  } catch { return false; }
}

const SYMBOL_PATHS = new Map([
  ["chart", "/v8/finance/chart/"],
  ["options", "/v7/finance/options/"],
  ["summary", "/v10/finance/quoteSummary/"],
  ["extensions", "/v7/finance/download/"],
  ["peers", "/v6/finance/recommendationsbysymbol/"],
  ["statements", "/ws/fundamentals-timeseries/v1/finance/timeseries/"],
  ["series", "/ws/fundamentals-timeseries/v1/finance/timeseries/"],
]);

// A ticker can itself be a blocked word. Only trust its exact position in
// a catalog request. Discovered URLs and redirects get no such exemption.
function isCatalogSymbolPath(task: YahooTask): boolean {
  const symbol = /^symbol:([A-Za-z0-9][A-Za-z0-9._=-]*)$/.exec(task.scopeKey)?.[1];
  if (!symbol) return false;
  const { host, path, purpose } = task.request;
  if (purpose === "discovery-page" && task.dataset === "discovery-page") {
    return YAHOO_DISCOVERY_SEEDS.some(seed => seed.replace("{symbol}", symbol) === `https://${host}${path}`);
  }
  const prefix = SYMBOL_PATHS.get(task.dataset);
  return host === "query1.finance.yahoo.com" && (!purpose || purpose === "business") &&
    prefix !== undefined && path === prefix + encodeURIComponent(symbol);
}

function validateTarget(task: YahooTask, url: URL, source: "catalog" | "dynamic" | "redirect"): void {
  const spec = task.request;
  const redirect = source === "redirect";
  const page = spec.purpose === "discovery-page";
  const asset = spec.purpose === "discovery-asset";
  if (!isAllowedYahooHost(spec.host, page || asset) || url.origin !== "https://" + spec.host ||
      url.username || url.password || (page && spec.host !== "finance.yahoo.com")) {
    throw new Error(redirect ? "redirect to disallowed host" : "host is not allowlisted");
  }
  if (spec.method === "POST") {
    if (redirect) throw new Error("POST redirect forbidden");
    if (page || asset || spec.host !== "query1.finance.yahoo.com" || !READ_ONLY_POST_PATHS.has(spec.path)) {
      throw new Error("POST path is not allowlisted as read-only");
    }
    return;
  }
  if (spec.method !== "GET" || spec.body != null) throw new Error("expected a read-only GET");
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    throw new Error("invalid Yahoo request or redirect path");
  }
  const allowed = page ? path === "/research-hub/screener/" || /^\/(?:$|(?:quote|markets|screener)(?:\/|$))/.test(path)
    : asset ? isReadableAsset(url.pathname)
    : /^\/(?:v\d+\/finance|ws|xhr)\//.test(path);
  const blocked = BLOCKED_ROUTE.test(path) && (source !== "catalog" || !isCatalogSymbolPath(task));
  if (!allowed || /%2f/i.test(url.pathname) || blocked || /[%\\?#\x00-\x1f]|\/{2}/.test(path)) {
    throw new Error(redirect ? "disallowed redirect path" : "GET path is not allowlisted as read-only");
  }
}

export const MIN_YAHOO_RETRY_MS = 1000;
// Yahoo financial pages can return ~38 KiB of headers. Keep the larger
// direct parser limit scoped to that host and retain the configured proxy.
const maxHeaderSize = 64 * 1024;
const proxy = config.proxyUrl ? new ProxyAgent({ uri: config.proxyUrl, maxHeaderSize }) : undefined;
const pageAgent = proxy ?? new Agent({ maxHeaderSize });

function retryDelay(header: string | null, now: number, minimum: number): number {
  if (!header) return MIN_YAHOO_RETRY_MS;
  const ms = /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.max(minimum, Math.ceil(ms)) : MIN_YAHOO_RETRY_MS;
}

// Opt-in, request-local telemetry. Never attach it to a durable Capture.
export class YahooTransportDiagnostic {
  phase: "fetch" | "http" | "redirect" | "body" = "fetch";
  attempts = 0;
  lastHttpStatus: number | null = null;
  causeCode: string | null = null;
  failure: "network" | "timeout" | "rate-limit" | null = null;
  retryAfterMs: number | null = null;
}

const NETWORK_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT",
  "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_OVERFLOW", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT",
]);

class NetworkFailure extends Error {
  readonly causeCode: string | null;

  constructor(error: unknown, readonly timeout: boolean) {
    super(timeout ? "Yahoo request timed out" : "Yahoo network request failed");
    const e = error as { cause?: { code?: unknown }; code?: unknown } | null;
    const code = e?.cause?.code ?? e?.code;
    this.causeCode = typeof code === "string" && NETWORK_CODES.has(code) ? code : null;
  }
}

// Also interrupt injected sleeps and the shared HTTP limiter while the actual
// fetch receives the same cancellation signal.
async function interruptible<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export interface TransportOptions {
  fetcher?: typeof httpFetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  timeoutMs?: number;
}

export class YahooCaptureTransport {
  private readonly fetcher?: typeof httpFetch;
  private readonly now: () => number;
  private readonly sleep?: TransportOptions["sleep"];
  private readonly maxRetries: number;
  readonly timeoutMs: number;
  private cookie = "";
  private crumb = "";
  private crumbExpiresAt = 0;
  requestsUsed = 0;
  beforeRequest?: (host: string) => void;
  onResponseBytes?: (bytes: number) => void;
  signal?: AbortSignal;

  constructor(options: TransportOptions = {}) {
    this.fetcher = options.fetcher;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep;
    this.maxRetries = options.maxRetries ?? 2;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async rawFetch(url: string, init: RequestInit, diagnostic?: YahooTransportDiagnostic): Promise<{ response: Response; signal: AbortSignal }> {
    this.signal?.throwIfAborted();
    const host = new URL(url).hostname;
    // The shared limiter can outlive the lease. Wait before accepting
    // the debit so no async work separates the check from fetch().
    if (!this.fetcher) await interruptible(applyRateLimit(), this.signal);
    this.signal?.throwIfAborted();
    this.beforeRequest?.(host);
    this.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    this.requestsUsed++;
    if (diagnostic) {
      diagnostic.attempts++;
      diagnostic.phase = "fetch";
      diagnostic.causeCode = diagnostic.failure = null;
    }
    let response: Response;
    try {
      const request: RequestInit = { ...init, signal, redirect: "manual" };
      const dispatcher = host === "finance.yahoo.com" ? pageAgent : proxy;
      response = await interruptible(this.fetcher ? this.fetcher(url, request) : fetch(url, { ...request, dispatcher }), signal);
    } catch (error) {
      this.networkError(error);
    }
    if (diagnostic) {
      diagnostic.phase = "http";
      diagnostic.lastHttpStatus = response.status;
    }
    this.signal?.throwIfAborted();
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      // Standalone callers get the server's delay. Scheduled requests
      // (including probes) must always establish a positive cooldown.
      const retryAfterMs = retryDelay(response.headers.get("retry-after"), this.now(), this.beforeRequest ? MIN_YAHOO_RETRY_MS : 0);
      if (diagnostic) {
        diagnostic.failure = "rate-limit";
        diagnostic.retryAfterMs = retryAfterMs;
      }
      throw Object.assign(new Error("Yahoo HTTP 429"), { host, retryAfterMs });
    }
    return { response, signal };
  }

  private networkError(error: unknown): never {
    if (String(error instanceof Error ? error.message : error).includes("YAHOO_REQUEST_BUDGET_EXHAUSTED")) throw error;
    this.signal?.throwIfAborted();
    // Fetch and body errors can include a URL with a live crumb or proxy credentials.
    throw new NetworkFailure(error, error instanceof Error && error.name === "TimeoutError");
  }

  private async readText(response: Response, signal: AbortSignal): Promise<string> {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    try {
      while (true) {
        const { done, value } = await interruptible(reader.read(), signal)
          .catch(error => this.networkError(error));
        this.signal?.throwIfAborted();
        if (done) return text + decoder.decode();
        this.onResponseBytes?.(value.byteLength);
        text += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  private async backoff(ms: number): Promise<void> {
    this.signal?.throwIfAborted();
    try {
      if (this.sleep) await interruptible(this.sleep(ms), this.signal);
      else await delay(ms, undefined, { signal: this.signal });
    } finally {
      this.signal?.throwIfAborted();
    }
  }

  private async authRequest(stage: "cookie" | "crumb", url: string, init: RequestInit) {
    for (let attempt = 0; ; attempt++) {
      try {
        const { response, signal } = await this.rawFetch(url, init);
        if (response.status < 500) return { response, text: await this.readText(response, signal) };
        void response.body?.cancel().catch(() => {});
        if (attempt >= this.maxRetries) throw new Error(`yahoo ${stage} HTTP ${response.status}`);
      } catch (error) {
        if (!(error instanceof NetworkFailure) || attempt >= this.maxRetries) throw error;
      }
      await this.backoff(250 * (attempt + 1));
    }
  }

  private async refreshAnonymousSession(): Promise<void> {
    const { response: cookieRes } = await this.authRequest("cookie", "https://fc.yahoo.com/", {
      method: "GET",
      headers: { "user-agent": config.userAgent, accept: "text/plain,*/*" },
    });
    if (cookieRes.status >= 300 && cookieRes.status < 400) throw new Error(`yahoo cookie HTTP ${cookieRes.status}`);
    const cookie = cookieRes.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");
    if (!cookie) throw new Error("yahoo: no cookie from fc.yahoo.com");
    const { response: crumbRes, text } = await this.authRequest("crumb", "https://query2.finance.yahoo.com/v1/test/getcrumb", {
      method: "GET",
      headers: { "user-agent": config.userAgent, cookie },
    });
    const crumb = text.trim();
    if (!crumbRes.ok || !crumb) throw new Error(`yahoo: crumb HTTP ${crumbRes.status}`);
    this.cookie = cookie;
    this.crumb = crumb;
    this.crumbExpiresAt = this.now() + 25 * 60 * 1000;
  }

  private async session(): Promise<void> {
    if (!this.crumb || this.now() >= this.crumbExpiresAt) await this.refreshAnonymousSession();
  }

  async capture(task: YahooTask, wiring: { runId?: string; dynamic?: boolean; diagnostic?: YahooTransportDiagnostic } = {}): Promise<Capture> {
    const { diagnostic } = wiring;
    const spec = task.request;
    this.signal?.throwIfAborted();
    if (!spec.path.startsWith("/") || /[?#\\]/.test(spec.path) || !URL.canParse("https://" + spec.host + spec.path)) {
      throw new Error("invalid Yahoo request path");
    }
    const initial = new URL(buildUrl(spec));
    if (initial.pathname !== spec.path) throw new Error("invalid Yahoo request path");
    validateTarget(task, initial, wiring.dynamic || task.dynamic ? "dynamic" : "catalog");
    const wantsCrumb = requiresCrumb(spec.host, spec.path);
    let refreshedAfter401 = false;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (wantsCrumb) await this.session();
      let currentUrl = buildUrl(spec, wantsCrumb ? this.crumb : undefined);
      let response: Response;
      let signal: AbortSignal;
      try {
        for (let redirects = 0; ; redirects++) {
          ({ response, signal } = await this.rawFetch(currentUrl, {
            method: spec.method,
            headers: {
              "user-agent": config.userAgent,
              accept: "application/json, text/csv, text/plain, text/html, */*",
              ...(wantsCrumb ? { cookie: this.cookie } : {}),
              ...(spec.body != null ? { "content-type": "application/json" } : {}),
            },
            body: spec.body != null ? JSON.stringify(spec.body) : undefined,
          }, diagnostic));
          if (![301, 302, 303, 307, 308].includes(response.status)) break;
          if (diagnostic) diagnostic.phase = "redirect";
          void response.body?.cancel().catch(() => {});
          const location = response.headers.get("location");
          if (!location || !URL.canParse(location, currentUrl)) throw new Error("invalid redirect location");
          if (redirects >= 4) throw new Error("too many redirects");
          const next = new URL(location, currentUrl);
          validateTarget(task, next, "redirect");
          currentUrl = next.toString();
        }
        if (response.status === 401 && wantsCrumb && !refreshedAfter401) {
          void response.body?.cancel().catch(() => {});
          refreshedAfter401 = true;
          this.crumb = "";
          this.crumbExpiresAt = 0;
          attempt--;
          continue;
        }
        if (response.status < 500) {
          if (diagnostic) diagnostic.phase = "body";
          const capture = await this.finishCapture(task, response, currentUrl, Boolean(wiring.dynamic ?? task.dynamic), signal);
          if (diagnostic) diagnostic.phase = "http";
          return capture;
        }
        void response.body?.cancel().catch(() => {});
        lastError = new Error(`HTTP ${response.status}`);
      } catch (error) {
        if (!(error instanceof NetworkFailure)) throw error;
        if (diagnostic) {
          diagnostic.causeCode = error.causeCode;
          diagnostic.failure = error.timeout || error.causeCode === "ETIMEDOUT" || error.causeCode?.endsWith("_TIMEOUT")
            ? "timeout" : "network";
        }
        lastError = error;
      }
      if (attempt < this.maxRetries) await this.backoff(250 * (attempt + 1));
    }
    return this.failureCapture(task, null, lastError ?? new Error("request failed"));
  }

  private async finishCapture(
    task: YahooTask,
    response: Response,
    finalUrl: string,
    dynamic: boolean,
    signal: AbortSignal
  ): Promise<Capture> {
    const rawText = await this.readText(response, signal);
    const contentType = response.headers.get("content-type") ?? "";
    // Discovery sources are parsed in memory, then stripped by the service.
    const discovery = task.request.purpose === "discovery-page" || task.request.purpose === "discovery-asset";
    const flattened = discovery && response.ok
      ? { bodyText: rawText, leaves: [], redactedPaths: [], contentType: safeText(contentType) }
      : flattenResponseText(rawText, contentType);
    const bodyText = flattened.bodyText;
    const digest = createHash("sha256").update(bodyText).digest("hex");
    const id = createHash("sha256")
      .update(JSON.stringify({ taskKey: task.taskKey, digest, status: response.status }))
      .digest("hex")
      .slice(0, 32);
    const final = new URL(finalUrl);
    const query = sanitizeYahooQuery(Object.fromEntries(final.searchParams.entries()));
    return {
      id,
      taskKey: task.taskKey,
      dataset: task.dataset,
      scopeKey: task.scopeKey,
      variant: task.variant,
      method: task.request.method,
      host: final.hostname,
      path: final.pathname,
      query,
      body: sanitizeYahooBody(task.request.body),
      fetchedAt: new Date(this.now()).toISOString(),
      status: response.status,
      contentType: flattened.contentType,
      byteLength: Buffer.byteLength(bodyText),
      digest,
      bodyText,
      redactedPaths: flattened.redactedPaths,
      leaves: flattened.leaves,
      dynamic,
      error: null,
    };
  }

  private failureCapture(task: YahooTask, response: Response | null, error: Error): Capture {
    const digest = createHash("sha256").update(`ERROR:${error.message}`).digest("hex");
    // Identical failures on separate resumes must retain separate journal entries.
    const id = randomUUID().replaceAll("-", "");
    return {
      id,
      taskKey: task.taskKey,
      dataset: task.dataset,
      scopeKey: task.scopeKey,
      variant: task.variant,
      method: task.request.method,
      host: task.request.host,
      path: task.request.path,
      query: sanitizeYahooQuery(task.request.query ?? {}),
      body: sanitizeYahooBody(task.request.body),
      fetchedAt: new Date(this.now()).toISOString(),
      status: response?.status ?? 0,
      contentType: response?.headers.get("content-type") ?? "",
      byteLength: 0,
      digest,
      bodyText: "",
      redactedPaths: [],
      leaves: [],
      dynamic: Boolean(task.dynamic),
      error: error.message,
    };
  }
}

export function dynamicTaskFromSpec(input: {
  dataset: string;
  scopeKey: string;
  variant: string;
  request: YahooRequestSpec;
  parentKey?: string | null;
}): YahooTask {
  return makeTask({ ...input, dynamic: true });
}

export function redactHeaderPreview(headers: Headers): string {
  return [...headers.entries()]
    .filter(([key]) => !SENSITIVE_KEY_RE.test(key))
    .map(([key, value]) => `${key}: ${safeText(value)}`)
    .join("\n");
}

export function redactedRequestKey(task: YahooTask): string {
  return stableRequestKey(task.request);
}

export function methodAllowsBody(method: HttpMethod): boolean {
  return method === "POST";
}

export function readJsonPointer(node: JsonNode, pointer: string): JsonNode | undefined {
  if (pointer === "") return node;
  if (!pointer.startsWith("/")) throw new Error("JSON Pointer must start with /");
  let cur: JsonNode | undefined = node;
  for (const raw of pointer.slice(1).split("/")) {
    const segment = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (segment === "__proto__" || segment === "prototype" || segment === "constructor") {
      throw new Error(`unsafe JSON Pointer segment: ${segment}`);
    }
    if (!cur) return undefined;
    if (cur.kind === "object") {
      cur = cur.entries.find((entry) => entry.key === segment)?.value;
    } else if (cur.kind === "array") {
      if (!/^(?:0|[1-9]\d*)$/.test(segment)) return undefined;
      const index = Number(segment);
      if (index >= cur.items.length) return undefined;
      cur = cur.items[index];
    } else {
      return undefined;
    }
  }
  return cur;
}
