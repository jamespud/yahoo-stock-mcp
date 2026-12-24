import { createHash } from "node:crypto";
import { makeTask, type YahooTask } from "../providers/yahoo-contracts.js";
import { parseRule, ruleFromRequest, type Rule } from "../providers/yahoo-criteria.js";
import { sqliteDatabase } from "../storage/sqlite.js";
import { readCaptureBody } from "../storage/yahoo-objects.js";

export interface Continuation {
  children: YahooTask[];
  terminal?: string;
  failure?: string;
  members?: string[];
  rule?: Rule;
}

function invalid(failure: string): Continuation {
  return { children: [], failure };
}

const MAX_WINDOW = 10_000;
const EQUITY_PARTITION_FIELDS = ["intradaymarketcap", "marketCap", "regularMarketVolume", "volume"];
const OPTION_PARTITION_FIELDS = ["expiration", "expirationDate", "strike", "openInterest", "volume", "intradaymarketcap"];

function choosePartitionField(rows: any[], rule: Rule | null): { field: string; values: number[] } | null {
  const candidates = [
    ...(rule?.sortField ? [rule.sortField] : []),
    ...(rule?.quoteType === "OPTION" ? OPTION_PARTITION_FIELDS : EQUITY_PARTITION_FIELDS),
  ].filter((field, index, all) => all.indexOf(field) === index);
  for (const field of candidates) {
    const values = rows.map((row) => Number(row?.[field])).filter(Number.isFinite).sort((a, b) => a - b);
    if (new Set(values).size >= 2) return { field, values };
  }
  return null;
}

function partition(task: YahooTask, rows: any[]): Continuation {
  const body = task.request.body as any;
  const rule = ruleFromRequest(body);
  const picked = choosePartitionField(rows, rule);
  const spawnFor = (field: string) => (name: string, ...conditions: unknown[]) =>
    makeTask({
      dataset: task.dataset,
      scopeKey: task.scopeKey,
      parentKey: task.taskKey,
      variant: task.variant.replace(/:\d+$/, `:${name}:0`),
      request: {
        ...task.request,
        body: {
          ...body,
          offset: 0,
          sortField: "ticker",
          query: { operator: "and", operands: [...body.query.operands, ...conditions] },
        },
      },
    });
  if (!picked) {
    if (/^(?:retry:)?custom:region:\d+$/.test(task.variant)) {
      const field = "intradaymarketcap";
      const condition = (operator: string, n: number) => ({ operator, operands: [field, n] });
      const spawn = spawnFor(field);
      return {
        terminal: "partitioned",
        children: [
          spawn("missing", { operator: "must_not", operands: [condition("gte", 0)] }),
          spawn("small", condition("gte", 0), condition("lt", 1e8)),
          spawn("medium", condition("gte", 1e8), condition("lt", 1e9)),
          spawn("large", condition("gte", 1e9)),
        ],
      };
    }
    return invalid("screener truncated: no separating verified dimension");
  }
  const { field, values } = picked;
  const pivot = values[Math.floor(values.length / 2)];
  const condition = (operator: string, n: number) => ({ operator, operands: [field, n] });
  const spawn = spawnFor(field);
  const stagnant = body.query.operands.some(
    (op: any) =>
      op.operands[0] === field && (op.operator === "gte" ? pivot <= op.operands[1] : pivot >= op.operands[1]),
  );
  if (stagnant) return invalid("screener partition did not narrow the range");
  const children = [spawn("lo", condition("lt", pivot)), spawn("hi", condition("gte", pivot))];
  if (rows.some((row) => !Number.isFinite(Number(row?.[field])))) {
    children.push(spawn("missing", { operator: "must_not", operands: [condition("gte", 0)] }));
  }
  return { terminal: "partitioned", children };
}

function screenRows(result: any): any[] | undefined {
  return Array.isArray(result?.quotes)
    ? result.quotes
    : Array.isArray(result?.documents)
      ? result.documents
      : undefined;
}

function screenFamily(variant: string) {
  return variant.match(/^(?:retry:)?custom:region:/)?.[0] ?? variant.replace(/\d+$/, "");
}

// One fresh generation per query. Keep every superseded response for audit,
// but never seed a universe or count its rows against the replacement snapshot.
export async function screenPage(runId: string, task: YahooTask, data: any, sourceVersion?: string): Promise<Continuation> {
  const family = screenFamily(task.variant);
  const db = await sqliteDatabase();
  const result = data?.finance?.result?.[0];
  const requestRule = task.request.method === "POST" ? ruleFromRequest(task.request.body) : null;
  const responseRule = requestRule ?? parseRule(result?.rawCriteria ?? result?.criteria ?? result);
  const ruleEquivalent = requestRule && responseRule
    ? requestRule.quoteType === responseRule.quoteType &&
      JSON.stringify(requestRule.filters) === JSON.stringify(responseRule.filters)
    : null;
  const sortEquivalent = requestRule && responseRule
    ? requestRule.sortField === responseRule.sortField && requestRule.sortType === responseRule.sortType
    : null;
  const digest = sourceVersion ?? createHash("sha256").update(JSON.stringify(data ?? null)).digest("hex");
  db.prepare(
    `INSERT INTO yahoo_screen_evidence
     (run_id,task_key,source,source_version,rule_json,sort_field,sort_type,quote_type,
      rule_equivalent,sort_equivalent,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(run_id,task_key) DO UPDATE SET
       source=excluded.source,source_version=excluded.source_version,rule_json=excluded.rule_json,
       sort_field=excluded.sort_field,sort_type=excluded.sort_type,quote_type=excluded.quote_type,
       rule_equivalent=excluded.rule_equivalent,sort_equivalent=excluded.sort_equivalent,created_at=excluded.created_at`
  ).run(
    runId, task.taskKey, task.request.path, digest,
    responseRule ? JSON.stringify(responseRule) : null,
    responseRule?.sortField ?? null, responseRule?.sortType ?? null, responseRule?.quoteType ?? null,
    ruleEquivalent == null ? null : ruleEquivalent ? 1 : 0,
    sortEquivalent == null ? null : sortEquivalent ? 1 : 0,
    new Date().toISOString()
  );
  const retry = "retry:" + family + "0";
  if (
    !family.startsWith("retry:") &&
    db
      .prepare("SELECT 1 FROM yahoo_tasks WHERE run_id=? AND scope_key=? AND dataset='screener' AND variant=?")
      .get(runId, task.scopeKey, retry)
  )
    return { children: [], terminal: "superseded" };
  const page = await checkScreen(runId, task, data, family);
  if (!page.failure || family.startsWith("retry:")) return page;
  const root = db
    .prepare("SELECT * FROM yahoo_tasks WHERE run_id=? AND scope_key=? AND dataset='screener' AND variant=?")
    .get(runId, task.scopeKey, family + "0");
  if (!root) return page;
  return {
    terminal: "snapshot-retry",
    children: [
      makeTask({
        dataset: "screener",
        scopeKey: task.scopeKey,
        variant: retry,
        parentKey: task.taskKey,
        request: {
          method: root.method,
          host: root.host,
          path: root.path,
          query: JSON.parse(root.query_json),
          body: root.body_text ? JSON.parse(root.body_text) : undefined,
        },
      }),
    ],
  };
}

async function checkScreen(runId: string, task: YahooTask, data: any, family: string): Promise<Continuation> {
  const result = data?.finance?.result?.[0];
  const post = task.request.method === "POST";
  const rule = post ? ruleFromRequest(task.request.body) : parseRule(result?.rawCriteria ?? result?.criteria ?? result);
  if ((post || result?.rawCriteria || result?.criteria) && !rule) return invalid("unrecognized screener criteria");
  const rows = screenRows(result);
  if (!rows || rows.some((r) => typeof r?.symbol !== "string" || !r.symbol.trim()))
    return invalid("invalid screener members");
  const body = task.request.body as any;
  const start = Number(post ? body.offset : (task.request.query?.start ?? 0));
  const total = result.total;
  if (!Number.isSafeInteger(total) || total < 0) return invalid("invalid screener total");
  if (!Number.isSafeInteger(result.start) || result.start < 0) return invalid("missing screener start");
  const next = start + rows.length;
  const clamped = result.start !== start;
  if (post && ((start === 0 && total > MAX_WINDOW) || (clamped && start >= MAX_WINDOW))) {
    return partition(task, rows);
  }
  if (clamped || next > total || (!rows.length && next < total)) {
    return invalid(`screener truncated or drifted: requested=${start} returned=${result.start} total=${total}`);
  }
  const prefix = task.variant.replace(/\d+$/, "");
  const db = await sqliteDatabase();
  const page = (variant: string) =>
    db
      .prepare(
        "SELECT id, body_text FROM yahoo_captures WHERE run_id=? AND dataset='screener' AND scope_key=? AND variant=?",
      )
      .get(runId, task.scopeKey, variant);
  if (start > 0) {
    const first: any = page(prefix + "0");
    const initialText = first ? (await readCaptureBody(db, runId, String(first.id))).toString("utf8") : "";
    const initial = first && JSON.parse(initialText).finance.result[0];
    if (!initial || (initial.total ?? null) !== (result.total ?? null))
      return invalid("screener total changed while paging");
    if (rows.length && screenRows(initial)?.[0]?.symbol === rows[0].symbol)
      return invalid("screener repeated first member");
  }
  if (next < total) {
    if (!rows.length) return invalid("screener made no progress");
    const request = post
      ? { ...task.request, body: { ...body, offset: next } }
      : { ...task.request, query: { ...task.request.query, start: next } };
    return {
      children: [
        makeTask({
          dataset: task.dataset,
          scopeKey: task.scopeKey,
          parentKey: task.taskKey,
          variant: prefix + next,
          request,
        }),
      ],
    };
  }

  // Only seal the snapshot after all siblings have finished. Reconstruct IDs from durable
  // responses so the same checks apply after a pause or process restart.

  const other = db
    .prepare(
      `SELECT 1 FROM yahoo_tasks WHERE run_id=? AND dataset='screener' AND scope_key=?
    AND task_key<>? AND status='pending' AND substr(variant,1,?)=? LIMIT 1`,
    )
    .get(runId, task.scopeKey, task.taskKey, family.length, family);
  const check = other ? prefix : family;
  const seen = new Set(rows.map((r) => r.symbol));
  let expected = total;
  let count = rows.length;
  for (const row of db
    .prepare(
      `SELECT c.id AS capture_id,c.variant,t.terminal FROM yahoo_captures c
    JOIN yahoo_tasks t USING(run_id,task_key) WHERE c.run_id=? AND c.dataset='screener' AND c.scope_key=?
    AND substr(c.variant,1,?)=? AND c.http_status=200`,
    )
    .all(runId, task.scopeKey, check.length, check)) {
    const bodyText = (await readCaptureBody(db, runId, String(row.capture_id))).toString("utf8");
    const saved = JSON.parse(bodyText).finance.result[0];
    if (row.variant === check + "0") expected = saved.total ?? null;
    if (row.terminal === "partitioned") continue;
    const previous = screenRows(saved) ?? [];
    count += previous.length;
    for (const member of previous) seen.add(member.symbol);
  }
  if (count !== seen.size || (expected != null && seen.size !== Number(expected))) {
    return invalid(`screener unique members ${seen.size}, rows ${count}, expected ${expected}`);
  }
  return { children: [], terminal: rows.length ? "verified-members" : "empty", members: other ? undefined : [...seen], rule: rule ?? undefined };
}

function searchIds(data: any): string[] {
  return Object.entries(data ?? {}).flatMap(([branch, entries]) =>
    Array.isArray(entries)
      ? entries.map(
          (item) =>
            `${branch}:${item?.uuid ?? item?.symbol ?? item?.id ?? item?.url ?? item?.link ?? item?.title ?? JSON.stringify(item)}`,
        )
      : [],
  );
}

export async function searchPage(runId: string, task: YahooTask, data: any): Promise<Continuation> {
  if (!Array.isArray(data?.quotes) && !Array.isArray(data?.news)) return invalid("invalid search envelope");
  const query = task.request.query!;
  const db = await sqliteDatabase();
  // A larger count may overlap a later offset page. Only compare each traversal
  // against its own previous pages and the common root.
  const family = task.variant.split(":")[0] + ":";
  const seen = new Set<string>();
  for (const row of db
    .prepare(
      `SELECT id AS capture_id FROM yahoo_captures WHERE run_id=? AND scope_key=?
    AND dataset='search' AND http_status=200 AND (variant='start:0' OR substr(variant,1,?)=?)`,
    )
    .all(runId, task.scopeKey, family.length, family)) {
    const bodyText = (await readCaptureBody(db, runId, String(row.capture_id))).toString("utf8");
    for (const key of searchIds(JSON.parse(bodyText))) seen.add(key);
  }
  const ids = searchIds(data);
  const fresh = ids.some((id) => !seen.has(id));
  const children: YahooTask[] = [];
  const add = (variant: string, params: Record<string, number>) =>
    children.push(
      makeTask({
        dataset: task.dataset,
        scopeKey: task.scopeKey,
        parentKey: task.taskKey,
        variant,
        request: { ...task.request, query: { ...query, ...params } },
      }),
    );
  const root = task.variant === "start:0";
  if ((root || task.variant.startsWith("grow:")) && fresh) {
    const newsCount = Number(query.newsCount) + 20;
    const quotesCount = Number(query.quotesCount) + 20;
    add(`grow:${newsCount}`, { newsCount, quotesCount });
  }
  // Offset branches advance independently. A page of 20 quotes cannot advance by 50 news.
  for (const branch of ["news", "quotes"] as const) {
    const records = data[branch];
    const prefix = branch === "news" ? "start:" : "quotes:";
    if (!records?.length || !(root || task.variant.startsWith(prefix))) continue;
    if (!searchIds({ [branch]: records }).some((id) => !seen.has(id))) continue;
    const start = Number(query.start ?? 0) + records.length;
    add(prefix + start, { start, [branch === "news" ? "quotesCount" : "newsCount"]: 0 });
  }
  return { children, terminal: fresh ? "complete" : ids.length ? "no-new-ids" : "empty" };
}
