import { createHash } from "node:crypto";
import { ProxyAgent, WebSocket as UndiciWebSocket } from "undici";
import { config } from "../config.js";
import type { Capture } from "./yahoo-contracts.js";
import { flattenResponseText } from "./yahoo-transport.js";

export const YAHOO_STREAM_URL = "wss://streamer.finance.yahoo.com/?version=2";
export const YAHOO_STREAM_HOST = "streamer.finance.yahoo.com";

type ProtoType = "string" | "float" | "double" | "sint" | "int";

const PRICING_FIELDS: Record<number, { name: string; type: ProtoType }> = {
  1: { name: "id", type: "string" },
  2: { name: "price", type: "float" },
  3: { name: "time", type: "sint" },
  4: { name: "currency", type: "string" },
  5: { name: "exchange", type: "string" },
  6: { name: "quote_type", type: "int" },
  7: { name: "market_hours", type: "int" },
  8: { name: "change_percent", type: "float" },
  9: { name: "day_volume", type: "sint" },
  10: { name: "day_high", type: "float" },
  11: { name: "day_low", type: "float" },
  12: { name: "change", type: "float" },
  13: { name: "short_name", type: "string" },
  14: { name: "expire_date", type: "sint" },
  15: { name: "open_price", type: "float" },
  16: { name: "previous_close", type: "float" },
  17: { name: "strike_price", type: "float" },
  18: { name: "underlying_symbol", type: "string" },
  19: { name: "open_interest", type: "sint" },
  20: { name: "options_type", type: "sint" },
  21: { name: "mini_option", type: "sint" },
  22: { name: "last_size", type: "sint" },
  23: { name: "bid", type: "float" },
  24: { name: "bid_size", type: "sint" },
  25: { name: "ask", type: "float" },
  26: { name: "ask_size", type: "sint" },
  27: { name: "price_hint", type: "sint" },
  28: { name: "vol_24hr", type: "sint" },
  29: { name: "vol_all_currencies", type: "sint" },
  30: { name: "from_currency", type: "string" },
  31: { name: "last_market", type: "string" },
  32: { name: "circulating_supply", type: "double" },
  33: { name: "market_cap", type: "double" },
};

function readVarint(buf: Buffer, start: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let index = start;
  while (index < buf.length && shift <= 63n) {
    const byte = buf[index++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: index };
    shift += 7n;
  }
  throw new Error("invalid protobuf varint");
}

function zigZag(value: bigint): bigint {
  return (value >> 1n) ^ -(value & 1n);
}

function numberFromBigInt(value: bigint): number | string {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value.toString();
}

export interface DecodedPricing {
  fields: Record<string, unknown>;
  unknownFields: Array<{ field: number; wireType: number; value: string }>;
}

/** Decode Yahoo's public PricingData protobuf while retaining unknown future fields. */
export function decodePricingFrame(base64: string): DecodedPricing {
  const buf = Buffer.from(base64, "base64");
  const canonical = buf.toString("base64");
  if (!buf.length || (base64 !== canonical && base64 !== canonical.replace(/=+$/, ""))) {
    throw new Error("invalid pricing base64");
  }
  const fields: Record<string, unknown> = {};
  const unknownFields: Array<{ field: number; wireType: number; value: string }> = [];
  let index = 0;
  while (index < buf.length) {
    const key = readVarint(buf, index);
    index = key.next;
    const fieldNumber = Number(key.value >> 3n);
    if (fieldNumber < 1 || fieldNumber > 0x1fffffff) throw new Error("invalid protobuf field number");
    const wireType = Number(key.value & 7n);
    const schema = PRICING_FIELDS[fieldNumber];
    let rawValue = "";
    let decoded: unknown;
    if (wireType === 0) {
      const v = readVarint(buf, index);
      index = v.next;
      rawValue = v.value.toString();
      if (schema?.type === "sint") decoded = numberFromBigInt(zigZag(v.value));
      else if (schema?.type === "int") decoded = numberFromBigInt(v.value);
      else decoded = { varint: rawValue };
    } else if (wireType === 1) {
      if (index + 8 > buf.length) throw new Error("truncated protobuf fixed64");
      const slice = buf.subarray(index, index + 8);
      index += 8;
      rawValue = slice.toString("hex");
      decoded = schema?.type === "double" ? slice.readDoubleLE(0) : { fixed64: rawValue };
    } else if (wireType === 2) {
      const len = readVarint(buf, index);
      index = len.next;
      const end = index + Number(len.value);
      if (end > buf.length) throw new Error("truncated protobuf bytes");
      const slice = buf.subarray(index, end);
      index = end;
      rawValue = slice.toString("base64");
      decoded = schema?.type === "string" ? slice.toString("utf8") : { bytesBase64: rawValue };
    } else if (wireType === 5) {
      if (index + 4 > buf.length) throw new Error("truncated protobuf fixed32");
      const slice = buf.subarray(index, index + 4);
      index += 4;
      rawValue = slice.toString("hex");
      decoded = schema?.type === "float" ? slice.readFloatLE(0) : { fixed32: rawValue };
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
    if (schema && wireType !== 0 || schema && (schema.type === "sint" || schema.type === "int")) {
      fields[schema.name] = decoded;
    } else if (schema && wireType === 0 && (schema.type === "string" || schema.type === "float" || schema.type === "double")) {
      unknownFields.push({ field: fieldNumber, wireType, value: rawValue });
    } else if (schema) {
      unknownFields.push({ field: fieldNumber, wireType, value: rawValue });
    } else {
      unknownFields.push({ field: fieldNumber, wireType, value: rawValue });
    }
  }
  return { fields, unknownFields };
}

export interface PricingFrame {
  receivedAt: string;
  sequence: number;
  type: string;
  rawMessageBase64: string;
  decoded: Record<string, unknown>;
  unknownFields: Array<{ field: number; wireType: number; value: string }>;
  decodeError?: string;
}

function hasPricing(symbol: string, frames: PricingFrame[]): boolean {
  return frames.some(({ type, rawMessageBase64, decoded, decodeError }) =>
    type === "pricing" && rawMessageBase64 !== "" && !decodeError &&
    typeof decoded.id === "string" && decoded.id !== "" && decoded.id.toUpperCase() === symbol.toUpperCase() &&
    typeof decoded.price === "number" && Number.isFinite(decoded.price) && decoded.price > 0
  );
}

export interface StreamWindow {
  symbol: string;
  url: string;
  requestedSeconds: number;
  connected: boolean;
  verified: boolean;
  startedAt: string;
  finishedAt: string;
  frames: PricingFrame[];
  gaps: Array<{ from: string; to: string; reason: string }>;
  closeReason: string;
  errors: string[];
}

export interface StreamSocket {
  readyState: number;
  onopen: ((event: any) => void) | null;
  onmessage: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onclose: ((event: any) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface StreamOptions {
  seconds: number;
  signal?: AbortSignal;
  now?: () => number;
  createSocket?: (url: string, headers: Record<string, string>) => StreamSocket;
  heartbeatMs?: number;
}

function defaultSocket(url: string, headers: Record<string, string>): StreamSocket {
  const dispatcher = config.proxyUrl
    ? new ProxyAgent({ uri: config.proxyUrl, maxHeaderSize: 64 * 1024 })
    : undefined;
  return new UndiciWebSocket(url, { dispatcher, headers }) as unknown as StreamSocket;
}

export function captureYahooStreamWindow(symbol: string, options: StreamOptions): Promise<StreamWindow> {
  const seconds = Math.max(1, Math.min(3600, Math.floor(options.seconds)));
  const now = options.now ?? Date.now;
  const createSocket = options.createSocket ?? defaultSocket;
  const url = YAHOO_STREAM_URL;
  const startedMs = now();
  const startedAt = new Date(startedMs).toISOString();
  const endMs = startedMs + seconds * 1000;
  const frames: PricingFrame[] = [];
  const gaps: StreamWindow["gaps"] = [];
  const errors: string[] = [];
  let connected = false;
  let finished = false;
  let socket: StreamSocket | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let durationTimer: ReturnType<typeof setTimeout> | null = null;
  let abortHandler: (() => void) | null = null;

  return new Promise((resolve) => {
    const finish = (reason: string, gapReason = reason) => {
      if (finished) return;
      finished = true;
      const finishedMs = now();
      const missingFrom = connected ? finishedMs : startedMs;
      if ((!connected || reason !== "window-elapsed") && missingFrom < endMs) {
        gaps.push({
          from: new Date(missingFrom).toISOString(),
          to: new Date(endMs).toISOString(),
          reason: gapReason,
        });
      }
      if (durationTimer) clearTimeout(durationTimer);
      if (heartbeat) clearInterval(heartbeat);
      if (options.signal && abortHandler) options.signal.removeEventListener("abort", abortHandler);
      try { socket?.close(1000, "window complete"); } catch {}
      resolve({
        symbol,
        url,
        requestedSeconds: seconds,
        connected,
        verified: connected && hasPricing(symbol, frames),
        startedAt,
        finishedAt: new Date(finishedMs).toISOString(),
        frames,
        gaps,
        closeReason: reason,
        errors,
      });
    };

    if (options.signal?.aborted) { finish("aborted"); return; }
    try {
      socket = createSocket(url, { "user-agent": config.userAgent });
    } catch {
      errors.push("websocket connection failed");
      finish("connect-failed");
      return;
    }

    socket.onopen = () => {
      if (finished || connected) return;
      connected = true;
      try {
        socket!.send(JSON.stringify({ subscribe: [symbol] }));
      } catch {
        errors.push("websocket subscription failed");
        finish("subscribe-failed");
      }
      if (finished) return;
      heartbeat = setInterval(() => {
        if (!finished) {
          try { socket?.send(JSON.stringify({ subscribe: [symbol] })); } catch {}
        }
      }, Math.max(1000, options.heartbeatMs ?? Math.min(15_000, seconds * 1000)));
    };
    socket.onmessage = (event: any) => {
      if (finished || !connected) return;
      const receivedMs = now();
      if (receivedMs >= endMs) return;
      const receivedAt = new Date(receivedMs).toISOString();
      let outer: any;
      try {
        const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
        outer = JSON.parse(raw);
      } catch {
        errors.push("invalid websocket envelope");
        return;
      }
      const encoded = typeof outer?.message === "string" ? outer.message : "";
      const frame: PricingFrame = {
        receivedAt,
        sequence: frames.length + 1,
        type: String(outer?.type ?? "unknown"),
        rawMessageBase64: encoded,
        decoded: {},
        unknownFields: [],
      };
      if (outer?.type === "pricing" && encoded) {
        try {
          const decoded = decodePricingFrame(encoded);
          frame.decoded = decoded.fields;
          frame.unknownFields = decoded.unknownFields;
        } catch (err: any) {
          frame.decodeError = String(err?.message ?? err);
        }
      }
      frames.push(frame);
    };
    socket.onerror = () => {
      if (!finished) errors.push("websocket error");
    };
    socket.onclose = (event: any) => {
      const code = Number.isInteger(event?.code) ? event.code : "unknown";
      finish("closed-before-window-end", `closed:${code}`);
    };
    abortHandler = () => finish("aborted");
    options.signal?.addEventListener("abort", abortHandler, { once: true });
    durationTimer = setTimeout(() => finish("window-elapsed"), seconds * 1000);
  });
}

export async function streamCaptureRecord(
  symbol: string,
  window: StreamWindow,
  taskKey: string,
  scopeKey: string,
  variant: string
): Promise<Capture> {
  const verified = window.verified && window.connected && window.symbol === symbol && hasPricing(symbol, window.frames);
  const bodyText = JSON.stringify({ ...window, verified });
  const flattened = flattenResponseText(bodyText, "application/json");
  const digest = createHash("sha256").update(flattened.bodyText).digest("hex");
  const id = createHash("sha256").update(JSON.stringify({ taskKey, digest })).digest("hex").slice(0, 32);
  const complete = verified && window.gaps.length === 0 && window.closeReason === "window-elapsed";
  const status = complete ? 200 : window.connected ? 206 : 0;
  return {
    id,
    taskKey,
    dataset: "stream",
    scopeKey,
    variant,
    method: "GET",
    host: YAHOO_STREAM_HOST,
    path: "/",
    query: { version: "2" },
    body: null,
    fetchedAt: window.finishedAt,
    status,
    contentType: flattened.contentType,
    byteLength: Buffer.byteLength(flattened.bodyText),
    digest,
    bodyText: flattened.bodyText,
    redactedPaths: flattened.redactedPaths,
    leaves: flattened.leaves,
    dynamic: false,
    error: window.errors[0] ?? (window.connected ? null : "stream did not connect"),
  };
}
