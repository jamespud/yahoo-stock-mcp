import { createHash } from "node:crypto";
import { makeTask, stableRequestKey, type YahooRequestSpec, type YahooTask } from "../providers/yahoo-contracts.js";
import {
  compareMembers,
  decodeScreenJson,
  fieldValue,
  matchesFilter,
  parseRule,
  ruleFromRequest,
  ruleQuery,
  sameFilters,
  type Filter,
  type Rule,
} from "../providers/yahoo-criteria.js";
import { sqliteDatabase } from "../storage/sqlite.js";
import { directorySeedRows, type Member, type ScreenEvidence } from "../storage/yahoo-members.js";
import { readCaptureBody } from "../storage/yahoo-objects.js";
import { partitionIndex, partitionRules, proveScreen, type ScreenProof } from "./yahoo-partitions.js";

export interface Continuation {
  children: YahooTask[];
  terminal?: string;
  failure?: string;
  members?: string[];
  memberRows?: Member[];
  seedRows?: Member[];
  proof?: ScreenProof;
  evidence?: ScreenEvidence;
  rule?: Rule;
}

function invalid(failure: string): Continuation {
  return { children: [], failure };
}

const MAX_WINDOW = 10_000;
const prefixOf = (variant: string) => variant.replace(/\d+$/, "");
const familyOf = (variant: string) =>
  variant.match(/^(?:retry:)?(?:custom:region|predefined:[^:]+):/)?.[0] ?? prefixOf(variant);
const at = (request: YahooRequestSpec) =>
  Number(request.method === "POST" ? ((request.body as any)?.offset ?? 0) : (request.query?.start ?? 0));

function child(task: YahooTask, variant: string, request: YahooRequestSpec): YahooTask {
  return makeTask({ dataset: task.dataset, scopeKey: task.scopeKey, parentKey: task.taskKey, variant, request });
}

function queryTask(task: YahooTask, variant: string, rule: Rule): YahooTask {
  const { lang = "en-US", region } = task.request.query ?? {};
  return child(task, variant, {
    method: "POST",
    host: "query1.finance.yahoo.com",
    path: "/v1/finance/screener",
    query: { lang, region, formatted: "false", _: stableRequestKey(task.request).slice(0, 16) },
    body: {
      size: 250,
      offset: 0,
      quoteType: rule.quoteType,
      sortType: rule.sortType,
      sortField: rule.sortField,
      query: ruleQuery(rule),
      userId: "",
      userIdType: "guid",
    },
  });
}

function partitions(task: YahooTask, rule: Rule, rows: any[]): YahooTask[] {
  const depth = task.variant
    .slice(familyOf(task.variant).length)
    .split(":")
    .filter((part) => ["lo", "hi", "missing"].includes(part)).length;
  return partitionRules(rule, rows, depth).map((part, i) =>
    queryTask(task, prefixOf(task.variant) + ["lo", "hi", "missing"][i] + ":0", part),
  );
}

function screenRows(result: any): any[] | undefined {
  return Array.isArray(result?.quotes) ? result.quotes : Array.isArray(result?.documents) ? result.documents : undefined;
}

function evidenceFor(task: YahooTask, result: any, digest: string): ScreenEvidence {
  const requested = task.request.method === "POST" ? ruleFromRequest(task.request.body) : null;
  const present = ["rawCriteria", "criteria", "query", "criteriaMeta"].some((key) => result?.[key] !== undefined);
  const rule = present ? parseRule(result) : null;
  return {
    source: task.request.path,
    sourceVersion: digest,
    rule,
    createdAt: new Date().toISOString(),
    ruleEquivalent: requested && present ? !!rule && sameFilters(requested, rule) : null,
    sortEquivalent:
      requested && present
        ? !!rule && requested.sortField === rule.sortField && requested.sortType === rule.sortType
        : null,
  };
}

interface Segment {
  task: YahooTask;
  result: any;
  rows: any[];
  observed: number;
}

const listingMarkets = new Map([
  ...["NMS", "NYQ", "NCM", "NGM", "PNK", "ASE", "OQB", "OID", "OQX", "PCX", "NAE", "OPR"].map(
    (exchange) => [exchange, "US"] as const,
  ),
  ["HKG", "HK"],
  ["JPX", "JP"],
]);

export function listingMarket(row: any, exchange: string): string | null {
  // The response region may follow the request locale. Prefer an explicit
  // trading market and reject conflicts with a known exchange.
  const venue = listingMarkets.get(exchange);
  const reported = row.marketRegion ?? row.market;
  if (reported != null) {
    if (typeof reported !== "string") return null;
    const code = reported
      .trim()
      .toUpperCase()
      .replace(/_MARKET$/, "")
      .replace(/^US24$/, "US");
    return /^[A-Z]{2}$/.test(code) && (!venue || venue === code) ? code : null;
  }
  if (!venue || (row.region && String(row.region).toUpperCase() !== venue)) return null;
  return venue;
}

function asMember(row: any, rule: Rule | null, observed: number): Member | null {
  const symbol = row.symbol.trim().toUpperCase();
  const type = row.quoteType ?? row.asset;
  if (typeof type !== "string" || typeof row.exchange !== "string") return null;
  const asset = type.trim().toUpperCase();
  const exchange = row.exchange.trim().toUpperCase();
  const market = listingMarket(row, exchange);
  const firstSeen = row.firstSeen ?? observed;
  const validUntil = row.validUntil ?? null;
  if (
    !market ||
    !asset ||
    !exchange ||
    (rule && rule.quoteType !== asset) ||
    !Number.isSafeInteger(firstSeen) ||
    firstSeen < 0 ||
    firstSeen > observed ||
    (validUntil !== null && (!Number.isSafeInteger(validUntil) || validUntil <= observed))
  )
    return null;
  if (rule?.filters.some((filter) => matchesFilter(filter[0] === "region" ? { region: market } : row, filter) === false))
    return null;
  const id = JSON.stringify([market, exchange, asset, symbol]);
  return { id, symbol, market, exchange, asset, firstSeen, validUntil };
}

function identities(page: Segment, rule: Rule | null): string[] {
  return page.rows.map((row) => asMember(row, rule, page.observed)?.id ?? row.symbol.trim().toUpperCase());
}

function ordered(rows: any[], rule: Rule): boolean {
  const values = rows.map((row) => fieldValue(row, rule.sortField));
  return values.every(
    (value, i) =>
      value !== undefined && (!i || (rule.sortType === "ASC" ? values[i - 1]! <= value : values[i - 1]! >= value)),
  );
}

function sameSegment(a: Segment, b: Segment, rule: Rule, inOrder = true, predicates: Filter[] = []): boolean {
  if (a.result.total !== b.result.total || a.result.start !== b.result.start) return false;
  const left = identities(a, rule);
  const right = identities(b, rule);
  if (!compareMembers(left, right, inOrder)) return false;
  const byId = new Map(right.map((id, i) => [id, b.rows[i]]));
  const fields = [rule.sortField, ...rule.filters.map(([field]) => field)];
  return a.rows.every((row, i) => {
    const other = byId.get(left[i]);
    if (predicates.length) {
      const before = partitionIndex(row, predicates);
      if (before === undefined || before !== partitionIndex(other, predicates)) return false;
    }
    return fields.every((field) => fieldValue(row, field) === fieldValue(other, field));
  });
}

// Only the current response is in memory before saveYahooCapture commits.
// Recover the other segments from this run, scope, rule path and round.
function segmentReader(db: any, runId: string, current: Segment) {
  const { task } = current;
  const cache = new Map([[task.variant, current]]);
  const saved = db.prepare(
    `SELECT c.id,c.fetched_at,t.* FROM yahoo_tasks t JOIN yahoo_captures c USING(run_id,task_key)
     WHERE t.run_id=? AND t.scope_key=? AND t.dataset='screener' AND t.variant=? AND c.http_status=200
     AND t.status='complete' ORDER BY c.rowid DESC LIMIT 1`,
  );
  async function load(variant: string): Promise<Segment | undefined> {
    if (cache.has(variant)) return cache.get(variant);
    const row = saved.get(runId, task.scopeKey, variant);
    if (!row) return;
    const data = decodeScreenJson((await readCaptureBody(db, runId, row.id)).toString("utf8"));
    const result = data?.finance?.result?.[0];
    const rows = screenRows(result);
    if (!rows) return;
    const prior = {
      ...task,
      taskKey: row.task_key,
      variant,
      terminal: row.terminal,
      request: {
        method: row.method,
        host: row.host,
        path: row.path,
        query: JSON.parse(row.query_json),
        body: row.body_text ? JSON.parse(row.body_text) : undefined,
      },
    };
    const page = { task: prior, rows, result, observed: Date.parse(row.fetched_at) };
    cache.set(variant, page);
    return page;
  }
  return load;
}

async function traverse(runId: string, current: Segment, evidence: ScreenEvidence): Promise<Continuation> {
  const db = await sqliteDatabase();
  const { task, result, rows } = current;
  const family = familyOf(task.variant);
  const round = family.startsWith("retry:") ? 2 : 1;
  const prefix = prefixOf(task.variant);
  const post = task.request.method === "POST";
  const probe = prefix.startsWith(family + "probe:");
  const rule = post ? ruleFromRequest(task.request.body) : evidence.rule;
  const start = at(task.request);
  const total = result.total;
  const next = start + rows.length;
  const load = segmentReader(db, runId, current);
  if (
    round === 1 &&
    db
      .prepare("SELECT 1 FROM yahoo_tasks WHERE run_id=? AND scope_key=? AND dataset='screener' AND variant=?")
      .get(runId, task.scopeKey, "retry:" + family + "0")
  )
    return { children: [], terminal: "superseded" };

  const root = await load(family + "0");
  if (!root) return invalid("missing screener root");
  const rootRule = root.task.request.method === "POST" ? ruleFromRequest(root.task.request.body) : parseRule(root.result);
  const scopeKey =
    root.task.request.method === "GET" ? `${task.scopeKey}:${family.replace(/^retry:/, "").slice(0, -1)}` : task.scopeKey;
  const drift = (reason: string): Continuation => {
    if (round === 2) {
      const proof = proveScreen(
        { members: [], rawMembers: identities(root, rootRule), total: root.result.total, gaps: [reason] },
        round,
      );
      proof.scopeKey = scopeKey;
      if (reason === "offset-drift") return { ...invalid("screener repeated or skipped a page"), proof };
      return { children: [], terminal: "limited", proof };
    }
    const request = root.task.request;
    // Distinguish a fresh observation from a cache hit for the first round.
    return {
      terminal: "snapshot-retry",
      children: [child(task, "retry:" + family + "0", { ...request, query: { ...request.query, _: 2 } })],
    };
  };

  if (post && !rule) return invalid("unrecognized screener criteria");
  if (post && evidence.ruleEquivalent === false) return invalid("screener response rule mismatch");
  if (post && /^(?:retry:)?custom:region:$/.test(family)) {
    const market = /^(?:market|universe):([^:]+)/.exec(task.scopeKey)?.[1]?.toUpperCase();
    const requested = String(task.request.query?.region ?? market).toUpperCase();
    if (
      rule?.quoteType !== "EQUITY" ||
      (market && requested !== market) ||
      !rule.filters.some(
        ([field, op, value]) => field === "region" && op === "eq" && String(value).toUpperCase() === requested,
      )
    )
      return invalid("screener request does not match regional equity scope");
  }
  if (
    post &&
    rule &&
    prefix !== family &&
    rows.some((row) => rule.filters.some((filter) => filter[0] !== "region" && matchesFilter(row, filter) === false))
  ) {
    evidence.ruleEquivalent = false;
    return invalid("screener row violates partition predicate");
  }
  if (rule && evidence.sortEquivalent && !ordered(rows, rule)) evidence.sortEquivalent = false;
  if (!Number.isSafeInteger(total) || total < 0) {
    return {
      ...invalid("invalid screener total"),
      proof: {
        ...proveScreen({ members: [], rawMembers: identities(current, rule), total: null }, round),
        scopeKey,
      },
    };
  }
  if (!Number.isSafeInteger(result.start) || result.start < 0 || !Number.isSafeInteger(start) || start < 0)
    return invalid("missing screener start");

  const checking = prefix !== family && prefix.endsWith(":check:");
  const originalPrefix = checking ? prefix.slice(0, -"check:".length) : prefix;
  const initial = await load(originalPrefix + "0");
  if (!initial) return invalid("missing first screener page");
  if (initial.result.total !== total) return drift("total-drift");
  if (initial.result.snapshotId !== result.snapshotId) return drift("snapshot-drift");
  const clamped = !post && start >= MAX_WINDOW && result.start < start;
  if (!clamped && (result.start !== start || next > total || (!rows.length && next < total))) return drift("offset-drift");

  if (prefix === family + "probe:" && start === 0 && rule && rootRule) {
    if (!sameFilters(rootRule, rule) || !sameSegment(root, current, rootRule, false)) evidence.ruleEquivalent = false;
    else if (!compareMembers(identities(root, rootRule), identities(current, rule), true)) evidence.sortEquivalent = false;
  }
  const unverified = probe && (!evidence.ruleEquivalent || !evidence.sortEquivalent);
  if (checking) {
    const original = await load(originalPrefix + start);
    if (!rule || !original) return drift("member-moved-or-missing");
    const predicates: Filter[] = [];
    if (original.task.terminal === "partitioned") {
      // Each saved child request ends with its own split predicate. A parent
      // check can arrive before its siblings, including after a restart.
      const children = db.prepare(`SELECT body_text FROM yahoo_tasks
        WHERE run_id=? AND parent_key=? AND scope_key=? AND dataset='screener'
        AND variant IN (?,?,?)`).all(runId, original.task.taskKey, task.scopeKey,
        originalPrefix + "lo:0", originalPrefix + "hi:0", originalPrefix + "missing:0");
      for (const child of children) {
        const predicate = ruleFromRequest(JSON.parse(child.body_text))?.filters.at(-1);
        if (!predicate) return invalid("missing partition predicate");
        predicates.push(predicate);
      }
      if (predicates.length < 2) return invalid("missing partition predicate");
    }
    if (!sameSegment(original, current, rule, true, predicates)) return drift("member-moved-or-missing");
  } else if (!unverified && post && start === 0 && total > MAX_WINDOW) {
    const children = partitions(task, rule!, rows);
    if (children.length) return { terminal: "partitioned", children };
    // Reconcile this incomplete branch with the others before reporting the gap.
  } else if (!unverified) {
    const children: YahooTask[] = [];
    if (!clamped && next < total) {
      const request = post
        ? { ...task.request, body: { ...(task.request.body as object), offset: next } }
        : { ...task.request, query: { ...task.request.query, start: next } };
      children.push(child(task, prefix + next, request));
    }
    if (!post && !start && rule && total > 0) children.push(queryTask(task, family + "probe:0", rule));
    if (children.length) return { children };
  }

  const siblings = db
    .prepare(
      `SELECT variant,status,terminal FROM yahoo_tasks WHERE run_id=? AND dataset='screener' AND scope_key=?
     AND task_key<>? AND substr(variant,1,?)=?`,
    )
    .all(runId, task.scopeKey, task.taskKey, family.length, family);
  // A failed sibling already blocks completion. Retain this valid page so a
  // retry can seal the tree without replaying or poisoning successful checks.
  if (siblings.some((s: any) => ["pending", "running", "paused", "failed"].includes(s.status)))
    return { children: [], terminal: unverified ? "unverified-probe" : clamped ? "window-limit" : "page-read" };
  if (siblings.some((s: any) => s.status !== "complete")) return invalid("unread screener partition");

  return sealGeneration({
    task,
    root,
    rootRule,
    family,
    round,
    scopeKey,
    load,
    drift,
    unverified: unverified || siblings.some((s: any) => s.terminal === "unverified-probe"),
  });
}

interface Generation {
  task: YahooTask;
  root: Segment;
  rootRule: Rule | null;
  family: string;
  scopeKey: string;
  round: number;
  load: ReturnType<typeof segmentReader>;
  drift: (reason: string) => Continuation;
  unverified: boolean;
}

// Replay the expected tree from the predicates, not just the leaves that
// happen to have been saved. Parent samples and check pages never add rows.
async function sealGeneration(generation: Generation): Promise<Continuation> {
  const { task, root, rootRule, family, scopeKey, round, load, drift, unverified } = generation;
  const boundary: Segment[] = [];
  const gaps = new Set<string>();
  let moved = false;
  let duplicate = false;
  let sorted = true;
  const original: string[] = [];
  const candidates: string[] = [];
  const excludedAssets = new Map<string, number>();
  const leafIds = new Set<string>();
  const observedLeaves: string[] = [];
  const preset = root.task.request.method === "GET";
  if (!preset && root.result.total === 0) gaps.add("empty-directory");
  const invalidPreset = preset && !rootRule;
  if (invalidPreset) gaps.add("unrecognized-rule");
  const snapshots = new Set<string | undefined>();

  async function collect(path: string, expected: Rule | null): Promise<Member[]> {
    const head = await load(path + "0");
    if (!head) {
      gaps.add("missing-partition");
      return [];
    }
    const isRaw = path === family;
    const isPost = head.task.request.method === "POST";
    if (isRaw) original.push(...identities(head, expected));
    const size = head.result.total;
    const members: Member[] = [];
    if (isPost && !parseRule(head.result)) gaps.add("unverified-rule");
    if (isPost && size > MAX_WINDOW) {
      const requested = ruleFromRequest(head.task.request.body);
      if (!requested || !expected || !sameFilters(requested, expected)) {
        gaps.add("rule-drift");
        return [];
      }
      const parts = partitions(head.task, requested, head.rows);
      if (!parts.length) {
        gaps.add("no-separating-dimension-or-depth-limit");
        for (const row of head.rows) {
          const member = asMember(row, expected, head.observed);
          if (member) members.push(member);
        }
        return members;
      }
      // Replay the original split at each level, never resample its pivot
      // from the check page. The child requests persist the tightened bounds.
      const predicates: Filter[] = [];
      const branchById = new Map<string, number>();
      for (const [index, part] of parts.entries()) {
        const childRule = ruleFromRequest(part.request.body)!;
        predicates.push(childRule.filters.at(-1)!);
        const begin = observedLeaves.length;
        const branch = await collect(prefixOf(part.variant), childRule);
        for (let j = begin; j < observedLeaves.length; j++) branchById.set(observedLeaves[j], index);
        for (const member of branch) members.push(member);
      }
      const check = await load(path + "check:0");
      for (const sample of check ? [head, check] : [head]) {
        for (const [i, id] of identities(sample, expected).entries()) {
          const index = partitionIndex(sample.rows[i], predicates);
          if (index === undefined) gaps.add("unverified-" + predicates[0][0]);
          if (!branchById.has(id) || (index !== undefined && branchById.get(id) !== index)) moved = true;
        }
      }
      if (branchById.size !== size) moved = true;
      boundary.push(head);
      return members;
    }
    let offset = 0;
    let limitReached = false;
    let last = head;
    const all: any[] = [];
    do {
      const page = await load(path + offset);
      if (!isPost && page && offset >= MAX_WINDOW && page.result.start < offset) {
        const from = page.result.start;
        const repeated = original.slice(from, from + page.rows.length);
        if (page.result.total !== size || !compareMembers(repeated, identities(page, expected), true)) moved = true;
        limitReached = true;
        break;
      }
      if (!page || page.result.start !== offset || page.result.total !== size || at(page.task.request) !== offset) {
        gaps.add("missing-or-inconsistent-page");
        break;
      }
      const actual = isPost ? ruleFromRequest(page.task.request.body) : parseRule(page.result);
      if (isPost && offset && !parseRule(page.result)) gaps.add("unverified-rule");
      if (
        expected &&
        (!actual ||
          !sameFilters(expected, actual) ||
          expected.sortField !== actual.sortField ||
          expected.sortType !== actual.sortType)
      ) {
        gaps.add("rule-drift");
        break;
      }
      if (isRaw && offset) original.push(...identities(page, expected));
      if (isRaw) snapshots.add(page.result.snapshotId);
      for (const row of page.rows) {
        if (expected?.filters.some((filter) => matchesFilter(row, filter) === undefined))
          gaps.add("unverified-intradaymarketcap");
        const member = asMember(row, expected, page.observed);
        if (!isRaw) {
          const key = member?.id ?? row.symbol.trim().toUpperCase();
          if (leafIds.has(key)) duplicate = true;
          leafIds.add(key);
          observedLeaves.push(key);
        }
        if (member && !invalidPreset) members.push(member);
        else if (!preset && typeof row.quoteType === "string" && row.quoteType.toUpperCase() !== expected?.quoteType) {
          const type = /^[A-Z_]{1,24}$/.test(row.quoteType) ? row.quoteType : "UNKNOWN";
          excludedAssets.set(type, (excludedAssets.get(type) ?? 0) + 1);
        } else {
          gaps.add("unresolved-or-filter-mismatch");
          // Symbol-only regional results can seed an identity lookup. Never
          // count them as resolved equities or freeze a fabricated exchange.
          if (
            isRaw &&
            isPost &&
            !row.quoteType &&
            !row.asset &&
            !row.exchange &&
            !row.market &&
            !row.region &&
            /^[A-Z0-9.^_-]+$/i.test(row.symbol.trim())
          )
            candidates.push(row.symbol.trim().toUpperCase());
        }
      }
      all.push(...page.rows);
      last = page;
      offset += page.rows.length;
      if (!page.rows.length) break;
    } while (offset < size);
    if (offset !== size && !limitReached) gaps.add("incomplete partition");
    if (expected && !ordered(all, expected)) sorted = false;
    if (new Set(members.map((m) => m.id)).size !== members.length) duplicate = true;
    if (
      size > MAX_WINDOW ||
      (last !== head && !head.result.snapshotId && !gaps.size) ||
      (!isRaw && root.result.total > MAX_WINDOW)
    ) {
      boundary.push(head);
      if (last !== head) boundary.push(last);
    }
    return members;
  }

  let members = await collect(family, rootRule);
  if (preset && root.result.total && (rootRule || root.result.total > MAX_WINDOW)) {
    if (!rootRule || unverified) gaps.add("unverified-probe");
    else {
      const supplement = await collect(family + "probe:", rootRule);
      const union = new Map(supplement.map((m) => [m.id, m]));
      for (const m of members) {
        const match = union.get(m.id);
        if (!match) moved = true;
        else match.firstSeen = Math.min(match.firstSeen, m.firstSeen);
      }
      if (supplement.length !== root.result.total) moved = true;
      if (sorted && !gaps.size) {
        if (original.length < root.result.total) members = supplement;
        else if (
          !compareMembers(
            members.map((m) => m.id),
            supplement.map((m) => m.id),
            true,
          )
        )
          sorted = false;
      } else gaps.add("unverified-probe");
    }
  }
  if (duplicate || new Set(original).size !== original.length) return invalid("duplicate screener members");
  if (moved && !gaps.has("no-separating-dimension-or-depth-limit")) return drift("member-moved-or-missing");
  if (!sorted && boundary.length) return drift("sort-drift");

  if (boundary.length && !gaps.size) {
    const checks: YahooTask[] = [];
    for (const { task: previous } of boundary) {
      const variant = prefixOf(previous.variant) + "check:" + at(previous.request);
      if (await load(variant)) continue;
      const request = previous.request;
      checks.push(child(task, variant, { ...request, query: { ...request.query, _: stableRequestKey(request).slice(0, 16) } }));
    }
    if (checks.length) return { children: checks, terminal: "checking-boundaries" };
  }

  for (const [asset, count] of excludedAssets) gaps.add(`excluded-asset:${asset}:${count}`);
  const seedRows = preset ? undefined : directorySeedRows(members, gaps);
  const sameSnapshot = snapshots.size === 1 && !!root.result.snapshotId;
  const proof = proveScreen(
    {
      members: members.map((m) => m.id),
      rawMembers: original,
      total: root.result.total,
      gaps: [...gaps],
      excluded: [...excludedAssets.values()].reduce((sum, count) => sum + count, 0),
      ordered: preset && !!rootRule && sorted && (sameSnapshot || root.rows.length === root.result.total),
    },
    round,
  );
  proof.scopeKey = scopeKey;
  return {
    children: [],
    terminal: proof.memberComplete ? (members.length ? "verified-members" : "empty") : "limited",
    memberRows: members,
    seedRows,
    members: [...new Set([...members.map((m) => m.symbol), ...candidates])],
    proof,
    rule: rootRule ?? undefined,
  };
}

export async function screenPage(runId: string, task: YahooTask, data: any, sourceVersion?: string, fetchedAt?: string): Promise<Continuation> {
  data = decodeScreenJson(data);
  const result = data?.finance?.result?.[0];
  const digest =
    sourceVersion ??
    createHash("sha256")
      .update(JSON.stringify(data ?? null))
      .digest("hex");
  const evidence = evidenceFor(task, result, digest);
  if (fetchedAt) evidence.createdAt = fetchedAt;
  const rows = screenRows(result);
  if (!rows || rows.some((row) => typeof row?.symbol !== "string" || !row.symbol.trim()))
    return { ...invalid("invalid screener members"), evidence };
  const page = await traverse(runId, { task, result, rows, observed: Date.parse(evidence.createdAt) }, evidence);
  return { ...page, evidence };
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
