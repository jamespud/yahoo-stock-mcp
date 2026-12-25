import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { publishObject } from "../src/storage/yahoo-objects.js";

const root = resolve(import.meta.dirname, "..");
const limit = 500;
const chunkSize = 256 * 1024;
const digest = (body: Buffer) => createHash("sha256").update(body).digest("hex");

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

// Build outside the checkout so a stale dist/ or a simultaneous build cannot supply the CLI.
function pack(dir: string) {
  const cwd = join(dir, "source");
  mkdirSync(cwd);
  for (const name of ["package.json", "tsconfig.json", ".npmignore", ".env.example", "src", "db", "docs", "skills",
    "LICENSE", "README.md", "README.zh-CN.md", "quant/src", "quant/pyproject.toml", "quant/uv.lock", "quant/README.md"]) {
    cpSync(join(root, name), join(cwd, name), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "junction");
  const opts = { cwd, encoding: "utf8" as const, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 };
  try {
    execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"], opts);
  } catch (error) {
    if (error instanceof Error && "stdout" in error && error.stdout) {
      throw new Error("package build failed: " + String(error.stdout).trim().slice(0, 2000));
    }
    throw error;
  }
  const manifest = execFileSync("npm", ["pack", "--json", "--offline", "--ignore-scripts", "--cache", join(dir, "cache")], opts);
  const file = join(cwd, JSON.parse(manifest)[0].filename);
  execFileSync("tar", ["-xzf", file, "-C", dir], opts);
  return digest(readFileSync(file));
}

interface Capture {
  run_id: string;
  id: string;
  dataset: string;
  variant: string;
  scope_key: string;
  content_type: string;
  digest: string;
  object_digest: string;
  byte_length: number;
  http_status: number;
  error: string | null;
  redacted_paths_json: string;
  leaf_count: number;
}

type Leaf = { pointer: string; type: string; text: string | null };
class NumericToken {
  constructor(readonly raw: string) {}
}

// Independent of flattenResponseText: preserve numeric spelling, including unsafe integers.
function leavesOf(text: string, contentType: string): Leaf[] {
  let value: unknown = text;
  if (text.trim() && (/json/i.test(contentType) || /^\s*[[{]/.test(text))) {
    try {
      value = JSON.parse(text, (_k, v, context?: { source?: string }) =>
        typeof v === "number" ? new NumericToken(context?.source ?? "") : v);
    } catch { /* The archive preserves non-JSON error bodies as opaque text. */ }
  }
  const leaves: Leaf[] = [];
  function visit(node: unknown, pointer: string) {
    if (node instanceof NumericToken) {
      check(node.raw, "JSON parser does not expose original numbers");
      leaves.push({ pointer, type: "number", text: node.raw });
    } else if (node === null || typeof node !== "object") {
      leaves.push({ pointer, type: node === null ? "null" : typeof node, text: node === null ? null : String(node) });
    } else {
      const entries = Object.entries(node);
      if (!entries.length) leaves.push({ pointer, type: Array.isArray(node) ? "array" : "object", text: null });
      for (const [key, child] of entries) visit(child, pointer + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1"));
    }
  }
  visit(value, "");
  return leaves.sort((a, b) => Buffer.compare(Buffer.from(a.pointer), Buffer.from(b.pointer)));
}

type Query = Record<string, unknown>;
type Call = (tool: string, args: Query) => Promise<any>;
function counters() {
  return {
    captures: 0, evidenceOnly: 0, bytes: 0, leaves: 0, payloadPages: 0, historyPages: 0, scannedBytes: 0,
    emptyContinuations: 0, matchAfterEmpty: false, rejectedCursors: 0, coverageRows: 0, snapshotChecks: 0,
    seriesRows: { fields: 0, observations: 0, templates: 0, capabilities: 0 },
    seriesPages: { fields: 0, observations: 0, templates: 0, capabilities: 0 },
    legacyOffsetChecks: 0, optionExpiries: 0, optionContracts: 0,
  };
}
type Stats = ReturnType<typeof counters>;

async function capture(call: Call, c: Capture, body: Buffer, stats: Stats) {
  const id = c.id;
  const evidence = !body.length && (c.dataset.startsWith("discovery-") || (c.http_status === 0 && c.error != null));
  if (!evidence) {
    check(digest(body) === c.digest, id + " capture digest mismatch");
    check(body.length === c.byte_length, id + " capture byte length mismatch");
  } else stats.evidenceOnly++;
  const query = { runId: c.run_id, captureId: id };
  const paths = JSON.parse(c.redacted_paths_json);
  let offset = 0;
  do {
    const page = await call("payload", { ...query, maxBytes: chunkSize, offset });
    const end = Math.min(offset + chunkSize, body.length);
    check(page.captureId === id && page.runId === c.run_id && page.digest === c.digest &&
      page.totalBytes === body.length && page.contentType === (c.content_type ?? "") &&
      isDeepStrictEqual(page.redactedPaths, paths) && page.encoding === "base64" &&
      page.offset === offset && page.nextOffset === (end < body.length ? end : null) &&
      page.chunkBase64 === body.subarray(offset, end).toString("base64"), id + " payload mismatch at byte " + offset);
    stats.payloadPages++;
    offset = end;
  } while (offset < body.length);
  stats.bytes += offset;
  const expected = evidence ? [] : leavesOf(body.toString("utf8"), c.content_type);
  check(expected.length === c.leaf_count, id + " stored leaf count mismatch");
  let cursor: string | undefined;
  let pos = 0;
  let scanned = 0;
  do {
    const page = await call("history", { ...query, cursor, limit });
    check(Array.isArray(page.rows) && Number.isSafeInteger(page.scannedBytes) && page.scannedBytes >= 0,
      id + " invalid history page");
    scanned += page.scannedBytes;
    stats.scannedBytes += page.scannedBytes;
    if (scanned < body.length && !page.rows.length) {
      check(page.scannedBytes > 0 && page.nextCursor && page.nextCursor !== cursor, id + " stalled object scan");
      cursor = page.nextCursor;
      stats.historyPages++;
      continue;
    }
    check(Array.isArray(page.rows) && page.rows.length === Math.min(limit, expected.length - pos),
      id + " history page length mismatch at " + pos);
    check(scanned === body.length, id + " scan byte mismatch");
    scanned = 0;
    for (const row of page.rows) {
      const x = expected[pos++];
      check(row.runId === c.run_id && row.captureId === id && row.dataset === c.dataset &&
        row.variant === c.variant && row.scopeKey === c.scope_key &&
        row.pointer === x.pointer && row.type === x.type && row.text === x.text,
        id + " history mismatch at " + x.pointer);
    }
    check(pos < expected.length ? page.nextCursor && page.nextCursor !== cursor : page.nextCursor === null,
      id + " history cursor mismatch at " + pos);
    cursor = page.nextCursor;
    stats.historyPages++;
  } while (cursor);
  stats.captures++;
  stats.leaves += pos;
}

// Read the frozen tables independently. Do not use the production cursor query as its own oracle.
const views = {
  fields: `SELECT f.series_key AS key,f.names_json AS names,f.period,f.unit,f.origin,m.canonical,m.ambiguous
    FROM yahoo_field_registry f LEFT JOIN yahoo_field_mappings m USING(run_id,series_key)
    WHERE f.run_id=? ORDER BY f.series_key`,
  observations: `SELECT o.symbol,o.series_key AS key,o.as_of_date AS date,o.period,o.currency,o.basis,o.value,
    o.event_time AS timestamp,o.capture_id AS captureId,o.fetched_at AS fetchedAt,o.is_backfill AS backfill,
    m.canonical,m.ambiguous,f.unit,
    (min(o.value) OVER (PARTITION BY o.identity_key) <> max(o.value) OVER (PARTITION BY o.identity_key)) AS conflict
    FROM yahoo_observations o LEFT JOIN yahoo_field_registry f USING(run_id,series_key)
    LEFT JOIN yahoo_field_mappings m USING(run_id,series_key)
    WHERE o.run_id=? ORDER BY o.symbol,o.series_key,o.as_of_date,o.identity_key,o.value`,
  templates: `SELECT source,digest,fetched_at AS fetchedAt,status,json_array_length(fields_json) AS fields,
    json_array_length(keys_json) AS embedded FROM yahoo_template_versions WHERE run_id=? ORDER BY source,digest`,
  capabilities: `SELECT c.symbol,c.series_key AS key,c.status,c.http_status AS httpStatus,c.checked_at AS checkedAt,
    c.history_end AS historyEnd,m.canonical,m.ambiguous,coalesce(a.n,0) AS observations
    FROM yahoo_field_capabilities c LEFT JOIN yahoo_field_mappings m USING(run_id,series_key)
    LEFT JOIN (SELECT run_id,symbol,series_key,count(*) n FROM yahoo_observations GROUP BY run_id,symbol,series_key) a
    USING(run_id,symbol,series_key) WHERE c.run_id=? ORDER BY c.symbol,c.series_key`,
};

async function series(db: DatabaseSync, runId: string, call: Call, stats: Stats) {
  const source = db.prepare("SELECT * FROM yahoo_runs WHERE id=?").get(runId)?.field_source ?? runId;
  for (const view of Object.keys(views) as Array<keyof typeof views>) {
    const expected = db.prepare(views[view]).all(view === "fields" ? source : runId).map(row => ({ ...row }));
    if (view === "fields") for (const row of expected) row.names = JSON.parse(String(row.names));
    let cursor: string | undefined;
    let offset = 0;
    do {
      const page = await call("series", { runId, view, cursor, limit });
      const end = Math.min(offset + limit, expected.length);
      check(page.runId === runId && page.view === view && isDeepStrictEqual(page.rows, expected.slice(offset, end)),
        runId + " series " + view + " mismatch at " + offset);
      check(end < expected.length ? page.nextCursor && page.nextCursor !== cursor : page.nextCursor == null,
        runId + " series " + view + " cursor mismatch at " + end);
      if (cursor) check(page.nextOffset === null, view + " switched to offset during cursor replay");
      cursor = page.nextCursor;
      offset = end;
      stats.seriesPages[view]++;
    } while (cursor);
    stats.seriesRows[view] += offset;
  }
}

async function coverage(db: DatabaseSync, runId: string, call: Call, stats: Stats) {
  const expected = db.prepare(`SELECT run_id AS runId,scope_key AS scopeKey,dataset,variant,status,
    request_count AS requestCount,capture_count AS captureCount,bytes,leaf_count AS leafCount,
    earliest,latest,issues_json AS issues,last_success_at AS lastSuccessAt FROM yahoo_coverage
    WHERE run_id=? ORDER BY scope_key,dataset,variant`).all(runId).map(r => ({ ...r, issues: JSON.parse(String(r.issues)) }));
  for (let offset = 0; offset <= expected.length; offset += limit) {
    const page = await call("coverage", { runId, offset, limit });
    check(isDeepStrictEqual(page, expected.slice(offset, offset + limit)), runId + " coverage mismatch at " + offset);
  }
  stats.coverageRows += expected.length;
}

class ToolError extends Error {}
async function rejectCursor(call: Call, tool: string, query: Query, stats: Stats) {
  try {
    await call(tool, query);
  } catch (error) {
    if (error instanceof ToolError && /cursor/i.test(error.message)) {
      stats.rejectedCursors++;
      return;
    }
    throw error;
  }
  throw new Error(tool + " accepted an invalid cursor");
}

async function cursorChecks(db: DatabaseSync, runId: string, call: Call, stats: Stats) {
  for (const tool of ["history", "series"]) await rejectCursor(call, tool, { runId, cursor: "invalid!" }, stats);

  // Exercise empty pages without forcing a separate MCP roundtrip for every byte of a large object.
  const groups = db.prepare(`SELECT c.dataset,count(*) n,sum(o.bytes) bytes,sum(o.bytes>0) bodies,max(o.bytes) largest
    FROM yahoo_captures c JOIN yahoo_capture_refs r ON c.run_id=r.run_id AND c.id=r.capture_id
    JOIN yahoo_objects o ON o.digest=r.object_digest WHERE c.run_id=?
    GROUP BY c.dataset ORDER BY bytes`).all(runId);
  const group = groups.find(g => Number(g.bodies) >= 2);
  const scan = group ? [group] : groups;
  const bodies = scan.reduce((sum, g) => sum + Number(g.bodies), 0);
  if (bodies >= 2) {
    const largest = Math.max(...scan.map(g => Number(g.largest)));
    const scanBytes = largest <= 4096 ? 1 : Math.min(65536, Math.floor(largest / 3));
    const filter = { runId, dataset: group?.dataset, scanBytes, pathContains: "/__absent_c16_" + runId, limit: 1 };
    let cursor: string | undefined;
    let bytes = 0;
    const seen = new Set<string>();
    const total = scan.reduce((sum, g) => sum + Number(g.bytes), 0);
    const maxPages = scan.reduce((sum, g) => sum + Number(g.n), 0) + Math.ceil(total / scanBytes);
    do {
      const page = await call("history", { ...filter, cursor });
      check(Array.isArray(page.rows) && !page.rows.length && Number.isSafeInteger(page.scannedBytes) &&
        page.scannedBytes >= 0 && page.scannedBytes < scanBytes + 4096, "invalid empty scan page");
      bytes += page.scannedBytes;
      if (page.nextCursor === null) break;
      check(typeof page.nextCursor === "string" && page.nextCursor && !seen.has(page.nextCursor) &&
        seen.size + 1 < maxPages, "empty scan cursor did not advance");
      if (!cursor) {
        await rejectCursor(call, "history", { ...filter, cursor: page.nextCursor, pathContains: "/" }, stats);
        await rejectCursor(call, "history", { ...filter, cursor: page.nextCursor + "!" }, stats);
      }
      cursor = page.nextCursor;
      seen.add(page.nextCursor);
    } while (cursor);
    check(seen.size > 0 && bytes === total,
      "empty scan lost continuation or ignored scanBytes");
    stats.emptyContinuations += seen.size;
  }
  const run = db.prepare("SELECT status,work_snapshot,owner_token FROM yahoo_runs WHERE id=?").get(runId)!;
  const legacyReplay = run.work_snapshot === "v5-sealed:" + runId || (run.status !== "running" && run.owner_token == null);
  const source = db.prepare("SELECT * FROM yahoo_runs WHERE id=?").get(runId)?.field_source ?? runId;
  for (const view of Object.keys(views) as Array<keyof typeof views>) {
    const query = { runId, view, limit: 1 };
    const first = await call("series", query);
    const secondExists = db.prepare(views[view] + " LIMIT 1 OFFSET 1").get(view === "fields" ? source : runId);
    if (!secondExists) continue;
    check(first.nextCursor, view + " missing second page cursor");
    const cursor = first.nextCursor;
    await rejectCursor(call, "series", { ...query, cursor, view: view === "fields" ? "templates" : "fields" }, stats);
    await rejectCursor(call, "series", { ...query, cursor, offset: 1 }, stats);
    const next = await call("series", { ...query, cursor });
    if (legacyReplay) {
      check(first.nextOffset === 1, view + " missing legacy offset");
      const legacy = await call("series", { ...query, offset: 1 });
      check(isDeepStrictEqual(legacy.rows, next.rows), view + " legacy offset mismatch");
      stats.legacyOffsetChecks++;
    }
  }
}

// Only after comparing the entire archive, commit a second version in a disposable
// run on the MCP copy. Old cursors must ignore it and a fresh query must see it.
async function checkSnapshots(copy: DatabaseSync, objectRoot: string, call: Call, stats: Stats) {
  const runId = randomUUID();
  const stamp = new Date().toISOString();
  copy.prepare(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
    VALUES (?,'{}','packed-test','running',?,?)`).run(runId, stamp, stamp);
  function append(key: string, index: number) {
    const ref = publishObject(objectRoot, { dataset: "quote", status: 200, bodyText: JSON.stringify({ [key]: runId }) });
    copy.prepare("INSERT INTO yahoo_objects VALUES (?,?,?,?,?)").run(ref.digest, ref.bytes, ref.kind, objectRoot, stamp);
    copy.prepare(`INSERT INTO yahoo_captures(run_id,id,task_key,dataset,scope_key,variant,method,host,path,
      query_json,fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json)
      VALUES (?,?,?,'quote','symbol:TEST','sample','GET','fixture','/','{}',?,200,'application/json',?,?,'','[]')`)
      .run(runId, key, key, stamp, ref.bytes, ref.digest);
    copy.prepare("INSERT INTO yahoo_capture_refs VALUES (?,?,?,?,?,?)").run(runId, key, ref.digest, 1, index, stamp);
    copy.prepare("INSERT INTO yahoo_observations VALUES (?,?,'TEST',?,?,NULL,'12M','USD','reported',10,?,0,?)")
      .run(runId, key, key, stamp.slice(0, 10), key, stamp);
    copy.prepare("INSERT INTO yahoo_field_registry VALUES (?,?,'12M','USD','{}','test')").run(runId, key);
    copy.prepare("INSERT INTO yahoo_field_mappings VALUES (?,?,'Revenue',0)").run(runId, key);
    copy.prepare("INSERT INTO yahoo_template_versions VALUES (?,'layout',?,?,'[]','[]','parsed')").run(runId, key, stamp);
    copy.prepare("INSERT INTO yahoo_field_capabilities VALUES (?,'TEST',?,'verified',?,200,NULL)").run(runId, key, stamp);
  }
  append("B", 1);
  append("D", 2);
  const filter = { runId, pathPrefix: "/D", scanBytes: 1 };
  const empty = await call("history", filter);
  check(empty.rows.length === 0 && empty.nextCursor && empty.scannedBytes > 1, "expected empty scan with cursor");
  const hit = await call("history", { ...filter, cursor: empty.nextCursor });
  check(hit.rows.length === 1 && hit.rows[0].captureId === "D" && hit.rows[0].pointer === "/D" &&
    hit.rows[0].text === runId && hit.nextCursor === null, "missing hit after empty scan");
  stats.matchAfterEmpty = true;
  const queries: Array<{ tool: string; args: Query; cursor: string }> = [];
  for (const view of Object.keys(views)) {
    const args = { runId, view, limit: 1 };
    const first = await call("series", args);
    queries.push({ tool: "series", args, cursor: first.nextCursor });
  }
  const history = { runId, limit: 1 };
  const first = await call("history", history);
  queries.push({ tool: "history", args: history, cursor: first.nextCursor });
  append("C", 3);
  copy.prepare("UPDATE yahoo_field_mappings SET canonical='Changed' WHERE run_id=? AND series_key='D'").run(runId);
  for (const { tool, args, cursor } of queries) {
    const label = String(args.view ?? tool);
    check(cursor, label + " missing snapshot cursor");
    const tail = await call(tool, { ...args, cursor });
    const fresh = await call(tool, { ...args, limit: 500 });
    const key = (row: any) => tool === "history" ? row.captureId : row.key ?? row.digest;
    check(tail.nextCursor === null && tail.rows.length === args.limit && tail.rows.every((r: any) => key(r) === "D" &&
      (tool === "history" || label === "templates" || r.canonical === "Revenue")), label + " snapshot changed");
    check(fresh.rows.some((r: any) => key(r) === "C"), label + " fresh read missed appended row");
    stats.snapshotChecks++;
  }
}

async function replay(db: DatabaseSync, objects: string, call: Call) {
  const stats = counters();
  for (const row of db.prepare("SELECT id FROM yahoo_runs ORDER BY id").all()) {
    const runId = String(row.id);
    await cursorChecks(db, runId, call, stats);
    await series(db, runId, call, stats);
    await coverage(db, runId, call, stats);
    const expiries = new Set<number>();
    const contracts = new Set<string>();
    const captures = db.prepare(`SELECT c.*,r.object_digest,r.leaf_count FROM yahoo_captures c
      JOIN yahoo_capture_refs r ON c.run_id=r.run_id AND c.id=r.capture_id WHERE c.run_id=? ORDER BY c.id`);
    for (const row of captures.iterate(runId)) {
      const c = row as unknown as Capture;
      const body = gunzipSync(readFileSync(join(objects, c.object_digest + ".gz")));
      await capture(call, c, body, stats);
      if (c.dataset === "options" && c.scope_key === "symbol:AAPL" && c.http_status === 200) {
        const result = JSON.parse(body.toString("utf8")).optionChain.result[0];
        check(result.underlyingSymbol === "AAPL", c.id + " option identity mismatch");
        for (const chain of result.options) {
          expiries.add(chain.expirationDate);
          for (const leg of [...chain.calls, ...chain.puts]) {
            check(leg.contractSymbol && leg.expiration === chain.expirationDate, c.id + " option expiry mismatch");
            contracts.add(leg.contractSymbol);
          }
        }
      }
    }
    stats.optionExpiries += expiries.size;
    stats.optionContracts += contracts.size;
  }
  check(stats.captures > 0, "no captures for packed replay");
  await checkSnapshots(db, resolve(objects, ".."), call, stats);
  return stats;
}

export async function verifyPacked(source: DatabaseSync) {
  const dir = mkdtempSync(join(tmpdir(), "yahoo-v6-packed-"));
  const path = join(dir, "archive.db");
  const objectRoot = path + "-objects";
  const objects = join(objectRoot, "objects");
  const client = new Client({ name: "yahoo-v6-packed", version: "1.0" });
  let db: DatabaseSync | undefined;
  try {
    // Include committed WAL frames and never open the supplied database with the server.
    source.prepare("VACUUM INTO ?").run(path);
    db = new DatabaseSync(path);
    mkdirSync(objects, { recursive: true });
    for (const row of db.prepare("SELECT digest,root_path FROM yahoo_objects").iterate()) {
      const hash = String(row.digest);
      check(/^[a-f0-9]{64}$/.test(hash), "invalid object digest");
      copyFileSync(join(String(row.root_path), "objects", hash + ".gz"), join(objects, hash + ".gz"));
    }
    db.prepare("UPDATE yahoo_objects SET root_path=?").run(objectRoot);
    const packageSha256 = pack(dir);
    const migrations = loadSqliteMigrations(join(dir, "package/db/sqlite/migrations"));
    applySqliteMigrations({ db, path, close: () => db?.close() }, migrations);
    const transport = new StdioClientTransport({
      command: process.execPath, args: ["dist/cli.js", "server"], cwd: join(dir, "package"),
      env: { YAHOO_STOCK_MCP_SQLITE_PATH: path, YAHOO_STOCK_MCP_OBJECT_ROOT: objectRoot,
        YAHOO_STOCK_MCP_PROXY_URL: "", QUANT_ENABLED: "0" },
    });
    await client.connect(transport);
    const stats = await replay(db, objects, async (tool, args) => {
      const response = await client.callTool({ name: "get_yahoo_" + tool, arguments: args });
      const text = (response.content as { text: string }[])[0].text;
      if (response.isError) throw new ToolError(tool + ": " + text);
      return JSON.parse(text);
    });
    return { packageSha256, schemaVersion: migrations.at(-1)?.version, ...stats };
  } finally {
    try {
      await client.close();
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
