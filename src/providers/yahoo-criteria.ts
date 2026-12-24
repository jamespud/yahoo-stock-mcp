export interface Rule {
  quoteType: string;
  sortField: string;
  sortType: "ASC" | "DESC";
  filters: readonly [string, string, string | number][];
}

const ALLOWED_OPERATORS = new Set(["gt", "gte", "lt", "lte", "eq", "ne"]);
const FIELD_RE = /^[a-z_][a-z0-9_]*$/;

function operands(node: any): [string, string | number] | null {
  if (!Array.isArray(node) || node.length !== 2) return null;
  const [field, value] = node;
  if (typeof field !== "string" || !FIELD_RE.test(field)) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? [field, value] : null;
  }
  if (typeof value === "string") {
    if (!value || value.length > 128 || /(?:https?:|\/\/|javascript:|data:|__proto__|prototype|constructor)/i.test(value)) return null;
    return [field, value];
  }
  return null;
}

function parseCriteriaObject(value: any): { criteria: any; sortField: string; sortType: string; quoteType: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value.rawCriteria;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return {
        criteria: parsed.criteria ?? parsed,
        sortField: value.sortField ?? parsed.sortField,
        sortType: value.sortType ?? parsed.sortType,
        quoteType: value.quoteType ?? parsed.quoteType,
      };
    } catch {
      return null;
    }
  }
  return {
    criteria: value.criteria ?? value.query ?? value.rawCriteria,
    sortField: value.sortField,
    sortType: value.sortType,
    quoteType: value.quoteType,
  };
}

export function parseRule(data: unknown): Rule | null {
  if (typeof data === "string") {
    try {
      return parseRule(JSON.parse(data));
    } catch {
      return null;
    }
  }
  const parsed = parseCriteriaObject(data);
  if (!parsed) return null;
  const { criteria } = parsed;
  if (!criteria || typeof criteria !== "object" || Array.isArray(criteria)) return null;
  if (String(criteria.operator ?? "").toLowerCase() !== "and" || !Array.isArray(criteria.operands) || !criteria.operands.length) return null;
  const filters: [string, string, string | number][] = [];
  const seen = new Set<string>();
  for (const operand of criteria.operands) {
    if (!operand || typeof operand !== "object" || Array.isArray(operand)) return null;
    const operator = String(operand.operator).toLowerCase();
    if (!ALLOWED_OPERATORS.has(operator)) return null;
    const pair = operands(operand.operands);
    if (!pair) return null;
    const key = `${pair[0]}:${operator}`;
    if (seen.has(key)) return null;
    seen.add(key);
    filters.push([pair[0], operator, pair[1]]);
  }
  const sortField = typeof parsed.sortField === "string" ? parsed.sortField.trim() : "";
  const sortType = String(parsed.sortType ?? "").toUpperCase();
  if (!FIELD_RE.test(sortField) || (sortType !== "ASC" && sortType !== "DESC")) return null;
  const quoteType = typeof parsed.quoteType === "string" ? parsed.quoteType.trim().toUpperCase() : "";
  if (!quoteType || !/^[A-Z0-9_]+$/.test(quoteType)) return null;
  return { quoteType, sortField, sortType: sortType as "ASC" | "DESC", filters };
}

export function compareMembers(a: string[], b: string[], ordered: boolean): boolean {
  if (!ordered) return [...new Set(a)].sort().join("|") === [...new Set(b)].sort().join("|");
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function ruleFromRequest(body: unknown): Rule | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  return parseRule(body);
}
