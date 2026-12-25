import { parseJsonExact, type JsonNode } from "./yahoo-transport.js";

export type Filter = [string, string, string | number];
export interface Rule {
  quoteType: string;
  sortField: string;
  sortType: "ASC" | "DESC";
  filters: readonly Filter[];
}

// Only the keys are query fields. Yahoo's quote property names are read aliases.
const aliases: Record<string, string[]> = {
  ticker: ["symbol"],
  region: ["region", "marketRegion"],
  exchange: ["exchange"],
  intradaymarketcap: ["intradaymarketcap"],
  dayvolume: ["dayvolume", "regularMarketVolume", "volume"],
  open_interest: ["open_interest", "openInterest"],
  expiration: ["expiration", "expirationDate"],
  strike: ["strike"],
};
const textFields = new Set(["ticker", "region", "exchange"]);
const operators = new Set(["gt", "gte", "lt", "lte", "eq", "ne"]);

export function partitionFields(type: string): string[] {
  return type === "OPTION" ? ["expiration", "strike", "open_interest", "dayvolume"] : ["intradaymarketcap", "dayvolume"];
}

export function fieldValue(row: any, field: string): string | number | undefined {
  for (const key of aliases[field]) {
    const value = row[key];
    const raw = value && typeof value === "object" ? value.raw : value;
    if (textFields.has(field)) {
      if (typeof raw === "string" && raw.trim()) return raw.trim().toUpperCase();
    } else if (Number.isFinite(raw) && raw >= 0) return raw;
  }
}

// Quote marketCap is a different observation. It can suggest a split, but
// cannot prove an intradaymarketcap bound or the screener's missing branch.
export function matchesFilter(row: any, [field, operator, expected]: Filter): boolean | undefined {
  if (field === "intradaymarketcap" && !Object.hasOwn(row, field)) return undefined;
  const actual = fieldValue(row, field);
  if (operator === "missing") return aliases[field].every((key) => row[key] == null || row[key]?.raw === null);
  if (actual === undefined) return false;
  const value = typeof expected === "string" ? expected.toUpperCase() : expected;
  switch (operator) {
    case "eq":
      return actual === value;
    case "ne":
      return actual !== value;
    case "gt":
      return actual > value;
    case "gte":
      return actual >= value;
    case "lt":
      return actual < value;
    case "lte":
      return actual <= value;
    default:
      return false;
  }
}

function unambiguous(node: JsonNode): boolean {
  if (node.kind === "array") return node.items.every(unambiguous);
  if (node.kind !== "object") return true;
  const keys = new Set(node.entries.map((entry) => entry.key));
  return keys.size === node.entries.length && node.entries.every((entry) => unambiguous(entry.value));
}

// Check the complete wire envelope before JSON.parse can discard conflicting
// object keys. String-encoded criteria need the same check after unwrapping.
export function decodeScreenJson(value: unknown): any {
  if (typeof value !== "string") return value;
  try {
    return unambiguous(parseJsonExact(value)) ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

function filtersOf(query: any, fields: string[]): Filter[] | null {
  if (String(query?.operator).toLowerCase() !== "and" || !Array.isArray(query.operands) || !query.operands.length)
    return null;
  const filters: Filter[] = [];
  const seen = new Set<string>();
  for (const node of query.operands) {
    const missing = node?.operator === "must_not";
    const op = missing ? node.operands?.[0] : node;
    if (!Array.isArray(op?.operands) || op.operands.length !== 2 || typeof op.operator !== "string") return null;
    const [field, value] = op.operands;
    const operator = missing ? "missing" : op.operator.toLowerCase();
    if (typeof field !== "string" || (!missing && !operators.has(operator))) return null;
    if (textFields.has(field)) {
      if (!["eq", "ne"].includes(operator) || typeof value !== "string" || !/^[a-z0-9.^_-]{1,64}$/i.test(value))
        return null;
    } else if (!fields.includes(field) || !Number.isFinite(value) || value < 0) return null;
    // This is the sole negation supported, on nonnegative dimensions only.
    if (missing && (!Array.isArray(node.operands) || node.operands.length !== 1 || op.operator !== "gte" || value !== 0))
      return null;
    const key = field + ":" + operator;
    if (seen.has(key) || filters.some(([f, o]) => f === field && (missing || o === "missing"))) return null;
    seen.add(key);
    filters.push([field, operator, value]);
  }
  return filters;
}

function signature(filters: readonly Filter[]): string {
  return JSON.stringify(
    filters
      .map(([field, op, value]) => JSON.stringify([field, op, typeof value === "string" ? value.toUpperCase() : value]))
      .sort(),
  );
}

export function sameFilters(a: Rule, b: Rule): boolean {
  return a.quoteType === b.quoteType && signature(a.filters) === signature(b.filters);
}

export function parseRule(data: unknown): Rule | null {
  const outer = decodeScreenJson(data);
  if (!outer || typeof outer !== "object" || Array.isArray(outer)) return null;
  const sources = [outer];
  for (const key of ["rawCriteria", "criteriaMeta"]) {
    if (!(key in outer)) continue;
    const part = decodeScreenJson(outer[key]);
    if (!part || typeof part !== "object" || Array.isArray(part)) return null;
    if (key === "rawCriteria" && !("operator" in part || "query" in part || "criteria" in part)) return null;
    sources.push(part);
  }
  const metadata = (key: string) => {
    const values = sources
      .filter((s) => key in s)
      .map((s) => (typeof s[key] === "string" ? s[key].trim().toUpperCase() : ""));
    return new Set(values).size === 1 ? values[0] : "";
  };
  const quoteType = metadata("quoteType");
  const sortType = metadata("sortType");
  const sortField = metadata("sortField").toLowerCase();
  if (!["OPTION", "EQUITY"].includes(quoteType) || (sortType !== "ASC" && sortType !== "DESC")) return null;
  const fields = partitionFields(quoteType);
  if (sortField !== "ticker" && !fields.includes(sortField)) return null;
  let filters: Filter[] | null = null;
  for (const source of sources) {
    const queries = ["criteria", "query"].filter((key) => key in source).map((key) => decodeScreenJson(source[key]));
    if ("operator" in source) queries.push(source);
    for (const query of queries) {
      const next = filtersOf(query, fields);
      if (!next || (filters && signature(filters) !== signature(next))) return null;
      filters = next;
    }
  }
  return filters ? { quoteType, sortField, sortType, filters } : null;
}

export function compareMembers(a: string[], b: string[], ordered: boolean): boolean {
  if (a.length !== b.length || new Set(a).size !== a.length || new Set(b).size !== b.length) return false;
  if (ordered) return a.every((value, index) => value === b[index]);
  const other = new Set(b);
  return a.every((value) => other.has(value));
}

export function ruleFromRequest(body: unknown): Rule | null {
  if (!body || typeof body !== "object" || !("query" in body)) return null;
  return parseRule(body);
}

export function ruleQuery(rule: Rule) {
  return {
    operator: "and",
    operands: rule.filters.map(([field, operator, value]) =>
      operator === "missing"
        ? { operator: "must_not", operands: [{ operator: "gte", operands: [field, 0] }] }
        : { operator, operands: [field, value] },
    ),
  };
}
