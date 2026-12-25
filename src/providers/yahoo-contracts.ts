import { createHash } from "node:crypto";

export type HttpMethod = "GET" | "POST";

// Yahoo keeps the class separator in the underlying ticker (BRK-B), while
// the OCC contract root omits it (BRKB). Never normalize the underlying itself.
export function matchesOptionRoot(symbol: string, root: string): boolean {
  const ticker = symbol.toUpperCase();
  const candidate = root.toUpperCase();
  return candidate === ticker ||
    (/^[A-Z]{1,4}-[A-Z]$/.test(ticker) && candidate === ticker.replace("-", ""));
}
export type TaskStatus = "pending" | "running" | "complete" | "restricted" | "limited" | "failed" | "paused" | "unprobed";

export interface Manifest {
  strategy?: "incremental" | "full" | "exhaustive";
  symbols?: string[];
  regions?: string[];
  universe?: string[];
  probeMarkets?: string[];
  depth?: 0 | 1 | 2 | 3 | 4;
  priority?: number;
  datasets?: string[];
  outputs?: ("archive" | "standard" | "analytics")[];
  from?: string;
  to?: string;
  queries?: string[];
  screens?: string[];
  sectors?: string[];
  industries?: string[];
  lang?: string;
  includeDiscovery?: boolean;
  maxRequests?: number;
  maxBytes?: number;
  streamSeconds?: number;
  fullHistory?: boolean;
}

export interface CatalogEntry {
  id: string;
  family: string;
  description: string;
  hosts: readonly string[];
  requiredVariables: readonly string[];
  readOnly: boolean;
}

export interface YahooRequestSpec {
  host: string;
  method: HttpMethod;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  allowRedirectHosts?: readonly string[];
  persistBody?: boolean;
  purpose?: "business" | "discovery-page" | "discovery-asset" | "stream";
}

export interface YahooTask {
  taskKey: string;
  parentKey?: string | null;
  dataset: string;
  scopeKey: string;
  variant: string;
  request: YahooRequestSpec;
  status: TaskStatus;
  attempts: number;
  terminal?: string | null;
  issue?: string | null;
  dynamic?: boolean;
}

export interface Leaf {
  pointer: string;
  type: "null" | "boolean" | "number" | "string" | "array" | "object";
  text: string | null;
}

export interface Capture {
  id: string;
  taskKey: string;
  dataset: string;
  scopeKey: string;
  variant: string;
  method: HttpMethod;
  host: string;
  path: string;
  query: Record<string, string>;
  body: string | null;
  fetchedAt: string;
  status: number;
  contentType: string;
  byteLength: number;
  digest: string;
  bodyText: string;
  redactedPaths: string[];
  leaves: Leaf[];
  dynamic: boolean;
  error: string | null;
}

export interface Coverage {
  runId: string;
  scopeKey: string;
  dataset: string;
  variant: string;
  status: TaskStatus;
  requestCount: number;
  captureCount: number;
  bytes: number;
  leafCount: number;
  earliest: string | null;
  latest: string | null;
  issues: string[];
  lastSuccessAt: string | null;
}

export interface RunReport {
  runId: string;
  status: "success" | "limited" | "partial" | "paused" | "failed";
  catalogVersion: string;
  startedAt: string;
  finishedAt: string | null;
  requestsUsed: number;
  bytesUsed: number;
  captures: number;
  leaves: number;
  tasks: Record<string, number>;
  datasets: string[];
  issues: string[];
  reusedCaptures?: number;
  screens?: Array<{
    scopeKey: string; versionId: string; rawUnique: number; total: number | null;
    matched: number; memberComplete: boolean; rankComplete: boolean; gaps: string[];
  }>;
  depthQueue?: Array<{layer:number; queued:number; expanded:number}>;
  layers?: Array<{layer:number; total:number; complete:number; pending:number}>;
  resumeId: string;
  retryAt?: string;
  series?: {
    fields:number; ambiguous:number; observations:number; backfilled:number; valuedKeys:number; conflicts:number;
    templates:Record<string,number>; capabilities:Record<string,number>;
  };
}

export const YAHOO_DATA_HOSTS = [
  "query1.finance.yahoo.com",
  "query2.finance.yahoo.com",
  "finance.yahoo.com",
] as const;

export const YAHOO_PUBLIC_ASSET_HOSTS = [
  "s.yimg.com",
  "static.yahoo.com",
] as const;

export const YAHOO_ALLOWED_HOSTS = [...YAHOO_DATA_HOSTS, ...YAHOO_PUBLIC_ASSET_HOSTS] as const;

export const YAHOO_STATIC_PREFIXES = [
  "/v1/finance/",
  "/v6/finance/",
  "/v7/finance/",
  "/v8/finance/",
  "/v10/finance/",
  "/ws/",
  "/ws/fundamentals-timeseries/",
  "/ws/insights/",
  "/xhr/",
] as const;

export function isAllowedYahooHost(hostname: string, asset = false): boolean {
  const h = hostname.toLowerCase();
  return asset
    ? (YAHOO_PUBLIC_ASSET_HOSTS as readonly string[]).includes(h) || h === "finance.yahoo.com" || h === "s.yimg.com"
    : (YAHOO_DATA_HOSTS as readonly string[]).includes(h);
}

export function canonicalQuery(query: Record<string, string | number | boolean | undefined> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(query).sort()) {
    const value = query[key];
    if (value === undefined || value === null) continue;
    out[key] = String(value);
  }
  return out;
}

export function stableRequestKey(request: YahooRequestSpec): string {
  const payload = {
    host: request.host,
    method: request.method,
    path: request.path,
    query: canonicalQuery(request.query),
    body: request.body ?? null,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
}

export function taskKey(
  dataset: string,
  scopeKey: string,
  variant: string,
  request: YahooRequestSpec
): string {
  return createHash("sha256")
    .update(JSON.stringify({ dataset, scopeKey, variant, request: stableRequestKey(request) }))
    .digest("hex");
}

export function makeTask(input: {
  dataset: string;
  scopeKey: string;
  variant: string;
  request: YahooRequestSpec;
  parentKey?: string | null;
  dynamic?: boolean;
}): YahooTask {
  return {
    taskKey: taskKey(input.dataset, input.scopeKey, input.variant, input.request),
    parentKey: input.parentKey ?? null,
    dataset: input.dataset,
    scopeKey: input.scopeKey,
    variant: input.variant,
    request: input.request,
    status: "pending",
    attempts: 0,
    terminal: null,
    issue: null,
    dynamic: input.dynamic ?? false,
  };
}

export function jsonPointerEscape(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

export function validateJsonPointer(pointer: string): void {
  if (pointer === "") return;
  if (!pointer.startsWith("/")) throw new Error("JSON Pointer must start with /");
  for (const raw of pointer.slice(1).split("/")) {
    const seg = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (seg === "__proto__" || seg === "prototype" || seg === "constructor") {
      throw new Error(`unsafe JSON Pointer segment: ${seg}`);
    }
  }
}

export function classifyStatus(status: number): TaskStatus {
  if (status >= 200 && status < 300) return "complete";
  if (status === 401 || status === 403 || status === 451) return "restricted";
  if (status === 404 || status === 405 || status === 410 || status === 422) return "limited";
  return "failed";
}
