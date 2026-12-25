import {
  compareMembers,
  fieldValue,
  matchesFilter,
  partitionFields,
  type Filter,
  type Rule,
} from "../providers/yahoo-criteria.js";

export interface ScreenProof {
  scopeKey?: string;
  round: number;
  rawUnique: number;
  total: number | null;
  matched: number;
  memberComplete: boolean;
  rankComplete: boolean;
  gaps: string[];
}

// The parent range remains implicit in the tighter bound. Repeating a gte or
// lt node would make the generated request ambiguous to the rule parser.
export function split(rule: Rule, field: string, pivot: number): Rule[] {
  if (!partitionFields(rule.quoteType).includes(field) || !Number.isFinite(pivot) || pivot <= 0) return [];
  const bounds = rule.filters.filter(([key]) => key === field);
  for (const [, op, value] of bounds) {
    if (op === "missing" || op === "eq" || typeof value !== "number") return [];
    if ((op === "gt" || op === "gte") && pivot <= value) return [];
    if ((op === "lt" && pivot >= value) || (op === "lte" && pivot > value)) return [];
  }
  return ["lt", "gte"].map((op) => {
    const filters = rule.filters.filter(
      ([key, old]) => key !== field || !(op === "lt" ? ["lt", "lte"] : ["gt", "gte"]).includes(old),
    );
    return { ...rule, filters: [...filters, [field, op, pivot] as Filter] };
  });
}

function sampleValues(rows: any[], field: string): number[] {
  const values: number[] = [];
  const currencies = new Set<string>();
  for (const row of rows) {
    const actual = fieldValue(row, field);
    if (typeof actual === "number") values.push(actual);
    else if (field === "intradaymarketcap" && !Object.hasOwn(row, field)) {
      const quote = row.marketCap?.raw ?? row.marketCap;
      if (Number.isFinite(quote) && quote >= 0) {
        // Only compare like quote units. financialCurrency is the issuer's
        // reporting currency and says nothing about the listing's quote.
        currencies.add(String(row.currency ?? "").toUpperCase());
        values.push(quote);
      }
    }
  }
  return currencies.size > 1 ? [] : [...new Set(values)].sort((a, b) => a - b);
}

export function partitionRules(rule: Rule, rows: any[], depth: number): Rule[] {
  if (depth >= 16) return [];
  for (const field of partitionFields(rule.quoteType)) {
    const values = sampleValues(rows, field).filter((value) =>
      rule.filters.every((filter) => filter[0] !== field || matchesFilter({ [field]: value }, filter)),
    );
    if (values.length < 2) continue;
    const branches = split(rule, field, values[Math.floor(values.length / 2)]);
    if (!branches.length) continue;
    if (!rule.filters.some(([key, op]) => key === field && op !== "ne")) {
      branches.push({ ...rule, filters: [...rule.filters.filter(([key]) => key !== field), [field, "missing", 0]] });
    }
    return branches;
  }
  // The regional endpoint can omit marketCap on the entire first page.
  // Try its known nonnegative domain once, including the complement.
  if (
    !depth &&
    rule.quoteType === "EQUITY" &&
    rule.filters.every(([key]) => key === "region") &&
    rows.every((row) => row.marketCap == null && row.intradaymarketcap == null)
  ) {
    const branches = split(rule, "intradaymarketcap", 1e8);
    branches.push({ ...rule, filters: [...rule.filters, ["intradaymarketcap", "missing", 0]] });
    return branches;
  }
  return [];
}

// The branch predicates must prove one and only one destination. An absent
// intradaymarketcap cannot be resolved from the quote's marketCap.
export function partitionIndex(row: unknown, predicates: Filter[]): number | undefined {
  let index: number | undefined;
  for (const [i, predicate] of predicates.entries()) {
    const match = matchesFilter(row, predicate);
    if (match === undefined || (match && index !== undefined)) return undefined;
    if (match) index = i;
  }
  return index;
}

interface Observations {
  members: string[];
  rawMembers?: string[];
  excluded?: number;
  total?: number | null;
  previousMembers?: string[];
  previousTotal?: number | null;
  ordered?: boolean;
  round?: number;
  gaps?: string[];
}

// The existing immutable version schema has no round column. Keep scope_key
// intact for consumers and encode the generation in the opaque version ID.
export const versionPrefix = (round: number) => `members-r${round}-`;

type Db = { prepare(sql: string): any };
export function proveScreen(source: Observations, round: number): ScreenProof;
export function proveScreen(db: Db, runId: string, scope: string, round: number): ScreenProof;
export function proveScreen(source: Observations | Db, run: string | number, scope?: string, generation = 1): ScreenProof {
  if ("prepare" in source) {
    const version = source
      .prepare(
        `SELECT * FROM yahoo_member_versions WHERE run_id=? AND scope_key=? AND id GLOB ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(run, scope, versionPrefix(generation) + "*");
    if (!version) return proveScreen({ members: [], gaps: ["missing-version"] }, generation);
    const { n } = source
      .prepare("SELECT COUNT(*) n FROM yahoo_members WHERE version_id=? AND exchange<>''")
      .get(version.id);
    const gaps: string[] = JSON.parse(version.gaps_json);
    if (n !== version.matched) gaps.push("version-count-mismatch");
    const memberComplete =
      !!version.member_complete &&
      !gaps.length &&
      n === version.matched &&
      n === version.total &&
      version.raw_unique >= 0 &&
      version.raw_unique <= n;
    return {
      scopeKey: scope,
      round: generation,
      rawUnique: version.raw_unique,
      matched: n,
      total: version.total,
      memberComplete,
      rankComplete: memberComplete && !!version.rank_complete && n === version.raw_unique,
      gaps,
    };
  }

  const raw = source.rawMembers ?? source.members;
  const rawUnique = new Set(raw).size;
  const unique = new Set(source.members);
  const matched = unique.size;
  const total = Number.isSafeInteger(source.total) && source.total! >= 0 ? source.total! : null;
  const gaps = new Set(source.gaps);
  const excluded = source.excluded ?? 0;
  if (total == null) gaps.add("unknown-total");
  else if (matched + excluded !== total) gaps.add(matched + excluded < total ? "incomplete partition" : "excess-members");
  if (matched !== source.members.length || rawUnique !== raw.length) gaps.add("duplicate-member");
  if (raw.filter((id) => !unique.has(id)).length > excluded) gaps.add("unmatched-original");
  if (source.previousMembers && !compareMembers(source.previousMembers, source.members, false))
    gaps.add("member-moved-or-missing");
  if (source.previousTotal != null && source.previousTotal !== total) gaps.add("total-drift");
  const memberComplete = gaps.size === 0 && excluded === 0 && matched === total;
  return {
    round: gaps.has("total-drift") ? 2 : (source.round ?? Number(run)),
    rawUnique,
    matched,
    total,
    memberComplete,
    rankComplete: memberComplete && source.ordered === true && compareMembers(raw, source.members, true),
    gaps: [...gaps],
  };
}
