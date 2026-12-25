import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { makeTask, type YahooTask } from "../src/providers/yahoo-contracts.js";
import { ruleFromRequest } from "../src/providers/yahoo-criteria.js";
import { screenPage } from "../src/services/yahoo-pages.js";
import { proveScreen } from "../src/services/yahoo-partitions.js";
import { freezeMembers, saveScreenEvidence } from "../src/storage/yahoo-members.js";
import { applySqliteMigrations } from "../src/storage/migrations.js";
import { openDatabase } from "../src/storage/database.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";
import { createYahooRun, saveYahooCapture } from "../src/storage/yahoo-full.js";

const tmp = mkdtempSync(join(tmpdir(), "yahoo-screen-"));
process.env.YAHOO_STOCK_MCP_SQLITE_PATH = join(tmp, "screen.db");
process.env.YAHOO_STOCK_MCP_OBJECT_ROOT = join(tmp, "objects");
const conn = openDatabase(process.env.YAHOO_STOCK_MCP_SQLITE_PATH);
applySqliteMigrations(conn);
conn.close();
const db = await sqliteDatabase();
after(() => {
  closeStorageBackend();
  rmSync(tmp, { recursive: true, force: true });
});

const body = {
  query: { operator: "and", operands: [{ operator: "eq", operands: ["region", "us"] }] },
  quoteType: "EQUITY",
  sortField: "ticker",
  sortType: "DESC",
  offset: 0,
  size: 250,
};
const region = makeTask({
  dataset: "screener",
  scopeKey: "universe:US",
  variant: "custom:region:0",
  request: {
    method: "POST",
    host: "query1.finance.yahoo.com",
    path: "/v1/finance/screener",
    query: { region: "US", lang: "en-US" },
    body,
  },
});
const equity = (symbol: string, marketCap?: number | null) => ({
  symbol,
  marketCap,
  quoteType: "EQUITY",
  region: "US",
  exchange: "NMS",
});

async function replay(root = region) {
  const { id } = await createYahooRun({ tasks: [root], manifest: {}, catalogVersion: "test" });
  async function send(task: YahooTask, quotes: any[], fields: Record<string, unknown> = {}) {
    const start = (task.request.body as any)?.offset ?? task.request.query?.start;
    const data = { finance: { result: [{ quotes, start, total: quotes.length, ...fields }] } };
    const bodyText = JSON.stringify(data);
    const digest = createHash("sha256").update(bodyText).digest("hex");
    const page = await screenPage(id, task, data, digest);
    await saveYahooCapture({
      runId: id,
      task,
      children: page.children,
      onCommit: () => {
        if (page.evidence) saveScreenEvidence(db, id, task.taskKey, page.evidence);
        if (page.proof) freezeMembers(db, id, page.proof, page.memberRows ?? []);
      },
      status: page.failure ? "failed" : page.terminal === "limited" ? "limited" : "complete",
      terminal: page.terminal ?? "complete",
      capture: {
        ...task.request,
        ...task,
        id: task.taskKey,
        query: {},
        body: JSON.stringify(task.request.body) ?? null,
        fetchedAt: new Date().toISOString(),
        status: 200,
        contentType: "application/json",
        byteLength: bodyText.length,
        digest,
        bodyText,
        redactedPaths: [],
        leaves: [],
        dynamic: false,
        error: null,
      },
    });
    return page;
  }
  return { id, send };
}

test("POST records independent filters and sort, never equates an absent echo", async () => {
  for (const [rawCriteria, rule, sort] of [
    [undefined, null, null],
    [{ ...body, query: { operator: "and", operands: [{ operator: "eq", operands: ["region", "jp"] }] } }, 0, 1],
    [{ ...body, sortType: "ASC" }, 1, 0],
    ["broken", 0, 0],
  ] as const) {
    const { id, send } = await replay();
    const page = await send(region, [equity("A")], { rawCriteria });
    const row = db.prepare("SELECT * FROM yahoo_screen_evidence WHERE run_id=?").get(id);
    assert.deepEqual([row.rule_equivalent, row.sort_equivalent], [rule, sort]);
    if (rule === 0) assert.equal(page.memberRows, undefined);
    if (rawCriteria == null) assert.equal(row.rule_json, null);
    if (sort === 0) assert.notEqual(page.proof?.rankComplete, true);
  }
});

test("regional membership retains exchange identity and excludes unresolved and foreign assets", async () => {
  const { send } = await replay();
  const page = await send(region, [
    equity("A"),
    { ...equity("A"), exchange: "NYQ" },
    { ...equity("ETF"), quoteType: "ETF" },
    { ...equity("HK"), region: "HK" },
    { symbol: "?" },
  ]);
  assert.deepEqual(
    page.memberRows?.map((m) => [m.symbol, m.exchange, m.market, m.asset]),
    [
      ["A", "NMS", "US", "EQUITY"],
      ["A", "NYQ", "US", "EQUITY"],
    ],
  );
  assert.equal(new Set(page.memberRows?.map((m) => m.id)).size, 2);
  assert.deepEqual(page.members, ["A"]);
  assert.equal(page.proof?.matched, 2);
  assert.equal(page.proof?.memberComplete, false);
  assert.equal(page.proof?.total, 5);
});

test("recursive cap split uses wire fields, excludes null from pivot and narrows prior bounds", async () => {
  const { send } = await replay();
  const page = await send(region, [equity("D", null), equity("C", 0), equity("B", 0), equity("A", 10)], { total: 25000 });
  assert.equal(page.children.length, 3);
  const parts = page.children.map((t) => ruleFromRequest(t.request.body)?.filters.at(-1));
  assert.deepEqual(parts.slice(0, 2), [
    ["intradaymarketcap", "lt", 10],
    ["intradaymarketcap", "gte", 10],
  ]);
  assert.equal(parts[2]?.[1], "missing");
  const child = await send(page.children[1], [equity("B", 10), equity("A", 20)], { total: 12000 });
  assert.equal(child.children.length, 2);
  assert.deepEqual(ruleFromRequest(child.children[1].request.body)?.filters, [
    ["region", "eq", "us"],
    ["intradaymarketcap", "gte", 20],
  ]);
  assert.ok(child.children.every((t) => (t.request.body as any).sortType === "DESC"));
});

test("same-count parent replacement cannot be hidden by disjoint child counts", async () => {
  const { send } = await replay();
  const page = await send(region, [equity("Z", 10), equity("B", 20)], { total: 10001, rawCriteria: body });
  const queue = [...page.children];
  let last = page;
  for (let i = 0; queue.length && i < 20; i++) {
    const task = queue.shift()!;
    const op = (task.request.body as any).query.operands.at(-1).operator;
    const rows =
      op === "lt"
        ? [equity("C", 10)]
        : op === "gte"
          ? Array.from({ length: 10000 }, (_, n) => equity(n ? "A" + String(10000 - n).padStart(5, "0") : "B", 20))
          : [];
    last = await send(task, rows, { rawCriteria: task.request.body });
    if (last.terminal === "snapshot-retry" || last.failure) break;
    queue.push(...last.children);
  }
  assert.equal(last.terminal, "snapshot-retry");
  assert.equal(last.memberRows, undefined);
  assert.equal(last.children[0].variant, "retry:custom:region:0");
});

test("total drift retries once and keeps generations separate", async () => {
  const { send } = await replay();
  const first = await send(region, [equity("Z")], { total: 3 });
  const retry = await send(first.children[0], [equity("Y")], { total: 2 });
  assert.equal(retry.terminal, "snapshot-retry");
  const next = await send(retry.children[0], [equity("B")], { total: 2 });
  const last = await send(next.children[0], [equity("A")], { total: 3 });
  assert.equal(last.proof?.round, 2);
  assert.equal(last.proof?.memberComplete, false);
  assert.ok(last.proof?.gaps.includes("total-drift"));
  assert.equal(last.children.length, 0);
  assert.ok(!last.members?.includes("Z"));
});

test("proof counts observations, separates original ranks, rejects drift and duplicates", () => {
  const raw = Array.from({ length: 10000 }, (_, i) => String(i));
  const short = proveScreen({ members: raw, total: 21928 }, 1);
  assert.deepEqual(
    [short.rawUnique, short.matched, short.memberComplete, short.rankComplete],
    [10000, 10000, false, false],
  );
  const full = proveScreen(
    { members: Array.from({ length: 21928 }, (_, i) => String(i)), rawMembers: raw, total: 21928 },
    1,
  );
  assert.deepEqual([full.rawUnique, full.matched, full.memberComplete, full.rankComplete], [10000, 21928, true, false]);
  for (const source of [
    { members: ["A", "A"], total: 1 },
    { members: ["A"], total: 2 },
    { members: ["A", "B"], total: 1 },
    { members: ["A"], total: null },
    { members: ["A"], total: 1, previousTotal: 2 },
    { members: ["A"], total: 1, previousMembers: ["B"] },
  ]) {
    const proof = proveScreen({ ...source, ordered: true }, 1);
    assert.deepEqual([proof.memberComplete, proof.rankComplete], [false, false]);
  }
  assert.equal(proveScreen({ members: ["A"], total: 1 }, 1).rankComplete, false);
});

test("frozen evidence is scoped by run, market and round and cannot promote gaps", () => {
  const proof = {
    round: 2,
    scopeKey: "universe:US",
    total: 3,
    matched: 2,
    rawUnique: 1,
    memberComplete: false,
    rankComplete: false,
    gaps: ["missing"],
  };
  const row = { id: "A", symbol: "A", market: "US", asset: "EQUITY", exchange: "NMS", firstSeen: 2, validUntil: null };
  const version = freezeMembers(db, "freeze", proof, [
    row,
    { ...row, id: "B", symbol: "B" },
    { ...row, id: "ETF", asset: "ETF" },
  ]);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_members WHERE version_id=?").get(version).n, 2);
  freezeMembers(db, "freeze", { ...proof, scopeKey: "universe:JP", total: 1, matched: 1 }, [{ ...row, market: "JP" }]);
  const got = proveScreen(db, "freeze", "universe:US", 2);
  assert.deepEqual([got.rawUnique, got.matched, got.total, got.memberComplete, got.rankComplete], [1, 2, 3, false, false]);
  assert.ok(got.gaps.includes("missing"));
  assert.equal(proveScreen(db, "freeze", "universe:US", 1).total, null);
  assert.throws(() => freezeMembers(db, "conflict", proof, [row, { ...row, exchange: "NYQ" }]), /conflicting/);
});

const preset = makeTask({
  dataset: "screener",
  scopeKey: "market:US:en-US",
  variant: "predefined:most_actives_options:0",
  request: {
    method: "GET",
    host: "query1.finance.yahoo.com",
    path: "/v1/finance/screener/predefined/saved",
    query: { region: "US", lang: "en-US", start: 0, count: 250, scrIds: "most_actives_options" },
  },
});
const opr = {
  quoteType: "OPTION",
  sortField: "dayvolume",
  sortType: "DESC",
  query: {
    operator: "and",
    operands: [
      { operator: "gt", operands: ["dayvolume", 100] },
      { operator: "gt", operands: ["open_interest", 500] },
      { operator: "eq", operands: ["exchange", "OPR"] },
    ],
  },
};
const option = (i: number) => ({
  symbol: "OPT" + i,
  quoteType: "OPTION",
  exchange: "OPR",
  volume: 30000 - i,
  openInterest: 600,
  expirationDate: { raw: 100 + (i % 250) },
  strike: 1,
});

test("a preset probe must match the original segment before recursive coverage can count", async () => {
  const { send } = await replay(preset);
  const rawCriteria = JSON.stringify(opr);
  const first = await send(preset, [option(0), option(1)], { total: 21928, rawCriteria });
  const probe = first.children.find((t) => t.request.method === "POST");
  assert.ok(probe);
  assert.equal(probe.request.path, "/v1/finance/screener");
  const mismatch = await send(probe, [option(2), option(3)], { total: 21928, rawCriteria });
  assert.equal(mismatch.children.length, 0);
  assert.equal(mismatch.memberRows, undefined);
});

test("GET clamp and recursively verified POST leaves count only real additional matches", async () => {
  const { send } = await replay(preset);
  const all = Array.from({ length: 21928 }, (_, i) => option(i));
  let queue = [preset];
  let final;
  let sawProbe = false;
  for (let i = 0; queue.length && i < 500; i++) {
    const task = queue.shift()!;
    const post = task.request.method === "POST";
    const b = task.request.body as any;
    const offset = post ? b.offset : Number(task.request.query?.start);
    const start = post ? offset : Math.min(offset, 9750);
    let rows = all;
    if (post) {
      sawProbe = true;
      assert.equal(b.sortField, "dayvolume");
      assert.ok(
        b.query.operands.some(
          (op: any) => op.operator === "gt" && op.operands[0] === "dayvolume" && op.operands[1] === 100,
        ),
      );
      for (const op of b.query.operands.slice(3)) {
        if (op.operator === "must_not") {
          rows = [];
          continue;
        }
        assert.equal(op.operands[0], "expiration");
        rows = rows.filter((r) =>
          op.operator === "lt" ? r.expirationDate.raw < op.operands[1] : r.expirationDate.raw >= op.operands[1],
        );
      }
    }
    const sample = rows.slice(start, start + 250);
    const page = await send(task, sample, { start, total: rows.length, rawCriteria: JSON.stringify(b ?? opr) });
    assert.equal(page.failure, undefined);
    queue.push(...page.children);
    if (page.proof) final = page;
  }
  assert.ok(sawProbe);
  assert.equal(queue.length, 0);
  assert.deepEqual(
    [final?.proof?.rawUnique, final?.proof?.matched, final?.proof?.memberComplete, final?.proof?.rankComplete],
    [10000, 21928, true, false],
  );
  assert.equal(final?.memberRows?.at(-1)?.asset, "OPTION");
});

test("screen evidence and member freezes follow the caller's commit or rollback", async () => {
  const { id } = await replay();
  const page = await screenPage(id, region, {
    finance: { result: [{ start: 0, total: 1, quotes: [equity("A")], rawCriteria: body }] },
  });
  const evidenceCount = () => db.prepare("SELECT COUNT(*) n FROM yahoo_screen_evidence WHERE run_id=?").get(id).n;
  const versionCount = () => db.prepare("SELECT COUNT(*) n FROM yahoo_member_versions WHERE run_id=?").get(id).n;
  assert.equal(evidenceCount(), 0);
  assert.ok(page.evidence && page.proof && page.memberRows);
  db.exec("BEGIN IMMEDIATE");
  try {
    saveScreenEvidence(db, id, region.taskKey, page.evidence);
    freezeMembers(db, id, page.proof, page.memberRows);
    assert.deepEqual([evidenceCount(), versionCount()], [1, 1]);
  } finally {
    db.exec("ROLLBACK");
  }
  assert.deepEqual([evidenceCount(), versionCount()], [0, 0]);
});

test("outer transaction can discard a successful freeze", () => {
  db.exec("BEGIN IMMEDIATE");
  try {
    freezeMembers(db, "outer", proveScreen({ members: ["A"], total: 1 }, 1), [
      { id: "A", symbol: "A", market: "US", asset: "EQUITY", exchange: "NMS", firstSeen: 1, validUntil: null },
    ]);
  } finally {
    db.exec("ROLLBACK");
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_member_versions WHERE run_id='outer'").get().n, 0);
});

test("unresolved regional symbols remain candidates without proving an identity", async () => {
  const { send } = await replay();
  const first = await send(region, [{ symbol: "AAA" }], { total: 2 });
  const page = await send(first.children[0], [{ symbol: "BBB" }], { total: 2 });
  assert.deepEqual(page.members, ["AAA", "BBB"]);
  assert.equal(page.proof?.matched, 0);
  assert.equal(page.proof?.memberComplete, false);
});

test("a changed boundary of a paged sample invalidates the replacement snapshot", async () => {
  const { send } = await replay();
  const first = await send(region, [equity("Z")], { total: 2, rawCriteria: body });
  const second = await send(first.children[0], [equity("A")], { total: 2, rawCriteria: body });
  const check = second.children.find((t) => (t.request.body as any).offset === 0);
  assert.ok(check);
  const changed = await send(check, [equity("Y")], { total: 2, rawCriteria: body });
  assert.equal(changed.terminal, "snapshot-retry");
  assert.equal(changed.memberRows, undefined);
});

test("a malformed preset cannot certify its matched set or ranking", async () => {
  const { send } = await replay(preset);
  const page = await send(preset, [option(0)], { rawCriteria: "broken" });
  assert.equal(page.proof?.rawUnique, 1);
  assert.equal(page.proof?.matched, 0);
  assert.equal(page.proof?.memberComplete, false);
  assert.equal(page.proof?.rankComplete, false);
});

test("a complete small sample detects disagreement beyond the first page", async () => {
  const { send } = await replay(preset);
  const first = await send(preset, [option(0)], { total: 2, rawCriteria: opr });
  const probe = first.children.find((t) => t.request.method === "POST");
  assert.ok(probe);
  const next = await send(probe, [option(0)], { total: 2, rawCriteria: opr });
  await send(first.children.find((t) => t.request.method === "GET")!, [option(1)], { total: 2, rawCriteria: opr });
  const last = await send(next.children[0], [option(2)], { total: 2, rawCriteria: opr });
  assert.equal(last.terminal, "snapshot-retry");
  assert.equal(last.memberRows, undefined);
});

test("a proof cannot promote a supplement that drops an observed original", () => {
  const proof = proveScreen({ members: ["A", "B"], rawMembers: ["X"], total: 2 }, 1);
  assert.equal(proof.memberComplete, false);
  assert.equal(proof.rankComplete, false);
});

test("an option preset freezes its own identities outside the regional equity version", async () => {
  const { send, id } = await replay(preset);
  const first = await send(preset, [option(1)], { rawCriteria: opr });
  const queue = [...first.children];
  let last = first;
  while (queue.length) {
    last = await send(queue.shift()!, [option(1)], { rawCriteria: opr });
    queue.push(...last.children);
  }
  assert.ok(last.proof?.memberComplete);
  assert.notEqual(last.proof?.scopeKey, region.scopeKey);
  assert.notEqual(last.proof?.scopeKey, preset.scopeKey);
  const version = freezeMembers(db, id, last.proof!, last.memberRows!);
  const saved = db.prepare("SELECT * FROM yahoo_members WHERE version_id=?").get(version);
  assert.deepEqual([saved.asset, saved.exchange], ["OPTION", "OPR"]);
  assert.equal(proveScreen(db, id, last.proof!.scopeKey!, 1).matched, 1);
});

test("a capture insert failure rolls back both evidence and member version", async () => {
  const { id, send } = await replay();
  db.exec(
    "CREATE TEMP TRIGGER reject_capture BEFORE INSERT ON yahoo_captures BEGIN SELECT RAISE(ABORT,'reject fixture'); END",
  );
  try {
    await assert.rejects(send(region, [equity("AAPL")], { rawCriteria: body }), /reject fixture/);
  } finally {
    db.exec("DROP TRIGGER reject_capture");
  }
  for (const table of ["yahoo_screen_evidence", "yahoo_member_versions", "yahoo_captures"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE run_id=?`).get(id).n, 0);
  }
  await send(region, [equity("AAPL")], { rawCriteria: body });
  for (const table of ["yahoo_screen_evidence", "yahoo_member_versions", "yahoo_captures"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE run_id=?`).get(id).n, 1);
  }
});

test("an unechoed region query cannot certify a complete directory", async () => {
  const { send } = await replay();
  const page = await send(region, [equity("AAPL")]);
  assert.equal(page.proof?.memberComplete, false);
  assert.equal(page.proof?.rankComplete, false);
});

test("a missing branch cannot silently validate against a different filter", async () => {
  const { send } = await replay();
  const page = await send(region, [equity("B", null), equity("A", 10), equity("C", 20)], {
    total: 12000,
    rawCriteria: body,
  });
  const missing = page.children.find((t) => (t.request.body as any).query.operands.at(-1)?.operator === "must_not")!;
  const wrong = await send(missing, [{ ...equity("A", 0), intradaymarketcap: 0 }], { rawCriteria: missing.request.body });
  assert.ok(wrong.failure);
  assert.equal(wrong.memberRows, undefined);
});

test("a capped partition with no varying dimension reports a gap without unbounded fallback", async () => {
  const { send } = await replay();
  const page = await send(region, [equity("B", 10), equity("A", 10)], { total: 12000, rawCriteria: body });
  assert.equal(page.terminal, "limited");
  assert.equal(page.children.length, 0);
  assert.equal(page.proof?.memberComplete, false);
  assert.equal(page.proof?.matched, 2);
});

test("equivalent filters with conflicting sort order do not get a positive sort verdict", async () => {
  const { send } = await replay();
  const page = await send(region, [equity("A"), equity("B")], { rawCriteria: body });
  assert.equal(page.evidence?.ruleEquivalent, true);
  assert.equal(page.evidence?.sortEquivalent, false);
  assert.equal(page.proof?.rankComplete, false);
});

test("a different market in the request cannot certify the active universe", async () => {
  const foreign = { ...body, query: { operator: "and", operands: [{ operator: "eq", operands: ["region", "hk"] }] } };
  const task = makeTask({ ...region, request: { ...region.request, body: foreign } });
  const { send } = await replay(task);
  const page = await send(task, [{ ...equity("0700.HK"), region: "HK", exchange: "HKG" }], { rawCriteria: foreign });
  assert.ok(page.failure);
  assert.equal(page.memberRows, undefined);
});

test("the same ID crossing its sampled partition boundary triggers a new round", async () => {
  const { send } = await replay();
  const first = await send(
    region,
    [
      { ...equity("Z", 10), intradaymarketcap: 10 },
      { ...equity("Y", 20), intradaymarketcap: 20 },
    ],
    { total: 10001, rawCriteria: body },
  );
  let last = first;
  for (const task of first.children) {
    const op = (task.request.body as any).query.operands.at(-1).operator;
    const rows =
      op === "lt"
        ? [equity("Y", 10)]
        : op === "gte"
          ? Array.from({ length: 10000 }, (_, n) => equity(n ? "A" + String(10000 - n).padStart(5, "0") : "Z", 20))
          : [];
    last = await send(task, rows, { rawCriteria: task.request.body });
  }
  assert.equal(last.terminal, "snapshot-retry");
  assert.equal(last.memberRows, undefined);
});

test("parent boundary rereads detect a pivot crossing even with stable IDs and ticker order", async () => {
  const { id, send } = await replay();
  const quote = (symbol: string, cap: number) => ({ ...equity(symbol), intradaymarketcap: cap });
  const high = Array.from({ length: 10000 }, (_, i) => quote(i ? "A" + String(10000 - i).padStart(5, "0") : "Y", 20));
  async function round(root: YahooTask) {
    const first = await send(root, [quote("Z", 10), high[0]], { total: 10001, rawCriteria: body });
    const queue = [...first.children];
    let last = first;
    while (queue.length) {
      const task = queue.shift()!;
      const op = ruleFromRequest(task.request.body)!.filters.at(-1)![1];
      const parent = op === "eq";
      const rows = parent ? [quote("Z", 20), high[0]] : op === "lt" ? [quote("Z", 10)] : op === "gte" ? high : [];
      last = await send(task, rows, { total: parent ? 10001 : rows.length, rawCriteria: task.request.body });
      if (last.terminal === "snapshot-retry" || last.failure) break;
      queue.push(...last.children);
    }
    return last;
  }
  const retry = await round(region);
  assert.equal(retry.terminal, "snapshot-retry");
  assert.equal(retry.children[0].variant, "retry:custom:region:0");
  const limited = await round(retry.children[0]);
  assert.equal(limited.terminal, "limited");
  assert.deepEqual(limited.children, []);
  const proof = proveScreen(db, id, region.scopeKey, 2);
  assert.equal(proof.memberComplete, false);
  assert.ok(proof.gaps.includes("member-moved-or-missing"));
});

test("a nested dayvolume crossing opens a retry before outstanding sibling checks", async () => {
  const { send } = await replay();
  const quote = (symbol: string, cap: number, volume: number) =>
    ({ ...equity(symbol), intradaymarketcap: cap, regularMarketVolume: volume });
  const low = quote("Z", 10, 1);
  const middle = quote("Y", 20, 10);
  const high = Array.from({ length: 10000 }, (_, i) => quote("X" + String(10000 - i).padStart(5, "0"), 20, 20));
  const first = await send(region, [low, middle], { total: 10002, rawCriteria: body });
  const [lo, hi, missing] = first.children;
  await send(lo, [low], { rawCriteria: lo.request.body });
  await send(missing, [], { rawCriteria: missing.request.body });
  const inner = await send(hi, [middle, high[0]], { total: 10001, rawCriteria: hi.request.body });
  const [small, large, empty] = inner.children;
  await send(small, [middle], { rawCriteria: small.request.body });
  await send(large, high, { rawCriteria: large.request.body });
  const checks = await send(empty, [], { rawCriteria: empty.request.body });
  const check = checks.children.find(t => t.variant === "custom:region:hi:check:0")!;
  const retry = await send(check, [quote("Y", 20, 20), high[0]], { total: 10001, rawCriteria: hi.request.body });
  assert.equal(retry.terminal, "snapshot-retry");
  assert.equal(retry.children[0].variant, "retry:custom:region:0");
});

test("a stale page from a partitioned generation cannot open another retry", async () => {
  const { send } = await replay();
  const first = await send(region, [equity("B", 10), equity("A", 20)], { total: 10001, rawCriteria: body });
  const low = first.children[0];
  const a = await send(low, [equity("B", 10)], { total: 2, rawCriteria: low.request.body });
  const retry = await send(a.children[0], [equity("C", 10)], { total: 3, rawCriteria: a.children[0].request.body });
  assert.equal(retry.terminal, "snapshot-retry");
  const obsolete = await send(first.children[1], [equity("A", 20)], { rawCriteria: first.children[1].request.body });
  assert.equal(obsolete.terminal, "superseded");
  assert.equal(obsolete.children.length, 0);
  const final = await send(retry.children[0], [equity("Q")], { rawCriteria: body });
  assert.deepEqual([final.members, final.proof?.round, final.proof?.matched], [["Q"], 2, 1]);
});

test("the same tied members in a different order only disprove sort equivalence", async () => {
  const { send } = await replay(preset);
  const rows = [option(0), { ...option(1), volume: 30000 }];
  const first = await send(preset, rows, { rawCriteria: opr });
  const probe = await send(first.children[0], [...rows].reverse(), { rawCriteria: opr });
  assert.equal(probe.evidence?.ruleEquivalent, true);
  assert.equal(probe.evidence?.sortEquivalent, false);
  assert.equal(probe.proof?.rankComplete, false);
});

test("storage cannot certify more original identities than the denominator", () => {
  const proof = {
    scopeKey: "universe:US",
    round: 1,
    rawUnique: 2,
    total: 1,
    matched: 1,
    memberComplete: true,
    rankComplete: true,
    gaps: [],
  };
  freezeMembers(db, "too-many", proof, [
    { id: "US:A", symbol: "A", market: "US", asset: "EQUITY", exchange: "NMS", firstSeen: 1, validUntil: null },
  ]);
  const got = proveScreen(db, "too-many", "universe:US", 1);
  assert.equal(got.memberComplete, false);
  assert.equal(got.rankComplete, false);
});

test("US 19980 replay: quoted cap is not the screener's intradaymarketcap", async () => {
  const { send } = await replay();
  const quote = (symbol: string, marketCap?: number, financialCurrency?: string) => ({
    ...equity(symbol, marketCap),
    market: "us_market",
    currency: "USD",
    financialCurrency,
    exchange: "PNK",
  });
  const ysg = { ...quote("YSG", 227100784, "CNY"), exchange: "NYQ" };
  const first = await send(region, [quote("ZZZOF", 2521, "CAD"), quote("ZZHGY", 1735357312, "CNY"), quote("ZULU"), ysg], {
    total: 19980,
  });
  const [low, high, missing] = first.children;
  assert.deepEqual((low.request.body as any).query.operands.at(-1).operands, ["intradaymarketcap", 227100784]);
  const lo = await send(low, [quote("ZZZOF", 2521, "CAD"), quote("ZULU"), quote("ZNAE"), quote("ZAA", 3748323), ysg], {
    total: 10578,
  });
  assert.equal(lo.failure, undefined);
  assert.equal(lo.terminal, "partitioned");
  assert.equal(lo.children.length, 2);
  assert.equal(lo.evidence?.ruleEquivalent, null);
  const hi = await send(high, [quote("ZZHGY", 1735357312, "CNY")], { total: 9066 });
  assert.equal(hi.failure, undefined);
  const absent = await send(missing, [quote("ZTST"), quote("MALDD", 744142, "HKD"), quote("FLLLD", 101683, "CAD")], {
    total: 336,
  });
  assert.equal(absent.failure, undefined);
  assert.equal(absent.children.length, 1);
  assert.equal(absent.evidence?.ruleEquivalent, null);
  assert.equal(absent.memberRows, undefined);
});

test("a marketCap proxy cannot certify the requested intraday cap even when all identities match", async () => {
  const { send } = await replay();
  const first = await send(region, [equity("Z", 1), equity("Y", 2)], { total: 10001, rawCriteria: body });
  let last = first;
  for (const task of first.children) {
    const op = (task.request.body as any).query.operands.at(-1).operator;
    const rows =
      op === "lt"
        ? [equity("Z", 1)]
        : op === "gte"
          ? Array.from({ length: 10000 }, (_, i) => equity(i ? "A" + String(10000 - i).padStart(5, "0") : "Y", 2))
          : [];
    last = await send(task, rows, { rawCriteria: task.request.body });
  }
  assert.equal(last.proof?.matched, 10001);
  assert.equal(last.proof?.memberComplete, false);
  assert.ok(last.proof?.gaps.includes("unverified-intradaymarketcap"));
});

test("listing market and exchange outweigh locale, currency never sets market", async () => {
  const { send } = await replay();
  const page = await send(
    region,
    [
      {
        ...equity("ZZZOF", 2521),
        market: "us_market",
        exchange: "PNK",
        region: "HK",
        currency: "USD",
        financialCurrency: "CAD",
      },
      { ...equity("YTESTQFTACHYON"), market: "us24_market", exchange: "NAE" },
      { ...equity("9999.HK"), market: "hk_market", exchange: "HKG", currency: "HKD" },
      { ...equity("9997.T"), exchange: "JPX", currency: "JPY" },
      { ...equity("XPU"), market: "us_market", quoteType: "ETF", exchange: "NGM" },
    ],
    { rawCriteria: body },
  );
  assert.deepEqual(
    page.memberRows?.map((m) => [m.symbol, m.market, m.exchange]),
    [
      ["ZZZOF", "US", "PNK"],
      ["YTESTQFTACHYON", "US", "NAE"],
    ],
  );
  assert.equal(page.proof?.memberComplete, false);
});

test("mixed quote currencies cannot provide a common market-cap pivot", async () => {
  const { send } = await replay();
  const first = await send(
    region,
    [
      { ...equity("B", 1), currency: "USD", regularMarketVolume: 10 },
      { ...equity("A", 500), currency: "HKD", regularMarketVolume: 20 },
    ],
    { total: 12000 },
  );
  assert.deepEqual((first.children[0].request.body as any).query.operands.at(-1).operands, ["dayvolume", 20]);
});

test("JP and HK full pages report excluded ETFs separately from pagination gaps", async () => {
  for (const [market, exchange, stock, etfs, currency] of [
    ["JP", "JPX", "9997.T", ["718A.T", "717A.T"], "JPY"],
    ["HK", "HKG", "9999.HK", ["7525.HK", "7225.HK"], "CNY"],
  ] as const) {
    const request = {
      ...region.request,
      query: { region: market, lang: "en-US" },
      body: {
        ...body,
        query: { operator: "and", operands: [{ operator: "eq", operands: ["region", market.toLowerCase()] }] },
      },
    };
    const task = makeTask({ ...region, scopeKey: "universe:" + market, request });
    const { id, send } = await replay(task);
    const base = { exchange, market: market.toLowerCase() + "_market", region: market, currency };
    const first = await send(task, [{ ...base, symbol: stock, quoteType: "EQUITY" }], { total: 3 });
    const last = await send(
      first.children[0],
      etfs.map((symbol) => ({ ...base, symbol, quoteType: "ETF" })),
      { total: 3 },
    );
    assert.deepEqual(last.members, [stock]);
    assert.deepEqual([last.proof?.rawUnique, last.proof?.matched, last.proof?.total], [3, 1, 3]);
    assert.equal(last.terminal, "limited");
    assert.deepEqual(last.proof?.gaps, ["unverified-rule", "excluded-asset:ETF:2"]);
    assert.deepEqual(proveScreen(db, id, task.scopeKey, 1).gaps, last.proof.gaps);
  }
});

test("a repeated identity keeps its earliest observation only within its validity interval", () => {
  const proof = {
    scopeKey: "universe:JP",
    round: 1,
    rawUnique: 1,
    total: 1,
    matched: 1,
    memberComplete: true,
    rankComplete: false,
    gaps: [],
  };
  const row = { id: "JPX:A", symbol: "A.T", market: "JP", asset: "EQUITY", exchange: "JPX", firstSeen: 5, validUntil: 10 };
  freezeMembers(db, "seen-before", proof, [row]);
  const again = freezeMembers(db, "still-listed", proof, [{ ...row, firstSeen: 9 }]);
  const relisted = freezeMembers(db, "relisted", proof, [{ ...row, firstSeen: 12, validUntil: null }]);
  const firstSeen = db.prepare("SELECT first_seen FROM yahoo_members WHERE version_id=?");
  assert.deepEqual([firstSeen.get(again).first_seen, firstSeen.get(relisted).first_seen], [5, 12]);
});

test("a readable preset page above 10000 is counted instead of assuming the cap", async () => {
  const { send } = await replay(preset);
  const first = await send(
    preset,
    Array.from({ length: 10000 }, (_, n) => option(n)),
    { total: 10002 },
  );
  const next = await send(first.children[0], [option(10000)], { total: 10002 });
  assert.equal(next.children[0]?.request.query?.start, 10001);
  const last = await send(next.children[0], [option(10001)], { total: 10002 });
  assert.equal(last.proof?.rawUnique, 10002);
  assert.equal(last.proof?.memberComplete, false);
});
