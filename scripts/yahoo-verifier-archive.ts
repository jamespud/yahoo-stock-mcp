import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, constants, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDatabase } from "../src/storage/database.js";

// Even a read-only query against WAL can create sidecars. Only open a private copy,
// including committed WAL frames. Refuse a moving source instead of mixing versions.
export function snapshot(source: string) {
  const dir = mkdtempSync(resolve(tmpdir(), "yahoo-verifier-"));
  const path = resolve(dir, "snapshot.db");
  const remove = () => rmSync(dir, { recursive: true, force: true });
  const stamp = () => ["", "-wal"].map(suffix => {
    const stat = statSync(source + suffix, { bigint: true, throwIfNoEntry: false });
    return stat && [stat.ino, stat.size, stat.mtimeNs].join("/");
  }).join(",");
  try {
    const before = stamp();
    copyFileSync(source, path, constants.COPYFILE_FICLONE);
    if (existsSync(source + "-wal")) copyFileSync(source + "-wal", path + "-wal");
    if (before !== stamp()) throw new Error("Yahoo database changed during snapshot");
    const objectsSource = process.env.YAHOO_STOCK_MCP_OBJECT_ROOT ? resolve(process.env.YAHOO_STOCK_MCP_OBJECT_ROOT) : source + "-objects";
    const objectsTarget = path + "-objects";
    if (existsSync(objectsSource)) cpSync(objectsSource, objectsTarget, { recursive: true });
    const conn = openDatabase(path);
    conn.db.prepare("UPDATE yahoo_objects SET root_path = ?").run(objectsTarget);
    conn.db.exec("PRAGMA query_only=ON");
    return { db: conn.db, path, close() { conn.close(); remove(); } };
  } catch (error) {
    remove();
    throw error;
  }
}

type LeafValue = { type: string; text: string | null };
class NumericLiteral {
  constructor(readonly source: string) {}
}

// V8's reviver receives the original numeric token, even outside the safe integer range.
// Keep this independent of the capture parser, its serializer and its pointer helpers.
function rebuild(body: string, contentType: string) {
  const expected = new Map<string, LeafValue>();
  function walk(node: any, pointer: string) {
    if (node instanceof NumericLiteral) {
      expected.set(pointer, { type: "number", text: node.source });
    } else if (node === null || typeof node !== "object") {
      expected.set(pointer, { type: node === null ? "null" : typeof node, text: node === null ? null : String(node) });
    } else {
      const keys = Object.keys(node);
      if (!keys.length) expected.set(pointer, { type: Array.isArray(node) ? "array" : "object", text: null });
      for (const k of keys) walk(node[k], pointer + "/" + k.replaceAll("~", "~0").replaceAll("/", "~1"));
    }
  }
  let value: unknown = body;
  if (/json/i.test(contentType) || /^\s*[[{]/.test(body)) {
    try {
      value = JSON.parse(body, (_key, v, context?: { source?: string }) =>
        typeof v === "number" ? new NumericLiteral(context?.source ?? "") : v);
    } catch { /* malformed JSON responses are archived as opaque text */ }
  }
  walk(value, "");
  return expected;
}

export function checkBody(c: any, rows: any[], block: (reason: string) => void) {
  const stripped = c.dataset.startsWith("discovery-") && !c.body_text;
  const transportError = c.http_status === 0 && !c.body_text;
  if (!stripped && !transportError) {
    if (createHash("sha256").update(c.body_text).digest("hex") !== c.digest) block("digest mismatch");
    if (Buffer.byteLength(c.body_text) !== c.byte_length) block("byte length mismatch");
  }
  const expected = stripped || transportError ? new Map<string, LeafValue>() : rebuild(c.body_text, c.content_type);
  const count = expected.size;
  let wrong = 0;
  let sample: string | undefined;
  for (const row of rows) {
    const leaf = expected.get(row.pointer);
    if (!leaf || leaf.type !== row.value_type || leaf.text !== row.value_text ||
        row.task_key !== c.task_key || row.scope_key !== c.scope_key || row.dataset !== c.dataset || row.variant !== c.variant) {
      wrong++;
      sample ??= row.pointer;
    }
    expected.delete(row.pointer);
  }
  if (wrong || expected.size) {
    block(`leaf mismatch missing=${expected.size} wrong/extra=${wrong} pointer=${sample ?? expected.keys().next().value}`);
  }
  return count;
}

export async function connectArchive(path: string, runId: string) {
  const client = new Client({ name: "yahoo-verifier", version: "1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "src/cli.ts", "server"],
    cwd: resolve(import.meta.dirname, ".."),
    env: { YAHOO_STOCK_MCP_SQLITE_PATH: path, QUANT_ENABLED: "0" },
  });
  const stats = { captures: 0, historyPages: 0, payloadPages: 0, coveragePages: 0, seriesPages: 0, seriesPagesByView: {} as Record<string, number>, leaves: 0 };
  try {
    await client.connect(transport);
  } catch (e) {
    await transport.close();
    throw e;
  }
  async function call(name: string, args: Record<string, unknown>) {
    const r = await client.callTool({ name, arguments: { runId, ...args } });
    if (r.isError) throw new Error(name + " failed");
    return JSON.parse((r.content as { text: string }[])[0].text);
  }
  async function coverage(rows: any[]) {
    let offset = 0;
    do {
      const page = await call("get_yahoo_coverage", { limit: 500, offset });
      stats.coveragePages++;
      if (!Array.isArray(page) || page.length !== Math.min(500, rows.length - offset)) throw new Error("MCP coverage count");
      for (const r of page) {
        const x = rows[offset++];
        if (r.runId !== runId || r.dataset !== x.dataset || r.scopeKey !== x.scope_key || r.variant !== x.variant ||
            r.leafCount !== x.leaf_count || r.requestCount !== x.request_count || r.captureCount !== x.capture_count ||
            r.status !== x.status || r.bytes !== x.bytes || r.earliest !== x.earliest || r.latest !== x.latest ||
            r.lastSuccessAt !== x.last_success_at || JSON.stringify(r.issues) !== JSON.stringify(JSON.parse(x.issues_json)))
          throw new Error("MCP coverage mismatch at " + offset);
      }
    } while (offset < rows.length || offset % 500 === 0 && offset > 0 && stats.coveragePages === offset / 500);
  }
  async function capture(c: any, rows: any[]) {
    const captureId = c.id;
    const body = Buffer.from(c.body_text);
    let offset = 0;
    do {
      const r = await call("get_yahoo_payload", { captureId, offset, maxBytes: 262144 });
      stats.payloadPages++;
      const bytes = Buffer.from(r.chunkBase64, "base64");
      const end = offset + bytes.length;
      if (r.runId !== runId || r.captureId !== captureId || r.digest !== c.digest || r.totalBytes !== body.length ||
          r.offset !== offset || r.nextOffset !== (end < body.length ? end : null) ||
          (!bytes.length && body.length) || !body.subarray(offset, end).equals(bytes)) throw new Error("MCP payload mismatch");
      offset = end;
    } while (offset < body.length);
    let cursor: string | undefined;
    let i = 0;
    do {
      const page = await call("get_yahoo_history", { captureId, limit: 500, cursor });
      stats.historyPages++;
      if (!Array.isArray(page.rows) || page.rows.length !== Math.min(500, rows.length - i)) throw new Error("MCP history page length");
      for (const r of page.rows) {
        const x = rows[i++];
        if (r.runId !== runId || r.captureId !== captureId || r.scopeKey !== x.scope_key ||
            r.dataset !== x.dataset || r.variant !== x.variant || r.pointer !== x.pointer ||
            r.type !== x.value_type || r.text !== x.value_text) throw new Error("MCP history mismatch at " + x.pointer);
      }
      stats.leaves += page.rows.length;
      cursor = page.nextCursor;
      if (Boolean(cursor) !== (i < rows.length)) throw new Error("MCP history cursor mismatch");
    } while (cursor);
    stats.captures++;
  }
  async function series(view: string, expected: any[]) {
    const limit = 500;
    let offset = 0;
    do {
      const page = await call("get_yahoo_series", { view, limit, offset });
      stats.seriesPages++;
      stats.seriesPagesByView[view] = (stats.seriesPagesByView[view] ?? 0) + 1;
      const end = Math.min(expected.length, offset + limit);
      if (page.runId !== runId || page.view !== view || page.nextOffset !== (end < expected.length ? end : null) ||
          !isDeepStrictEqual(page.rows, expected.slice(offset, end).map(row => ({ ...row }))))
        throw new Error(`MCP series ${view} mismatch at offset ${offset}`);
      offset = end;
    } while (offset < expected.length);
  }
  return { stats, coverage, capture, series, close: () => client.close() };
}
