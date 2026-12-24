export interface Rule {
  quoteType: string;
  sortField: string;
  sortType: "ASC" | "DESC";
  filters: readonly [string, string, string | number][];
}

const ALLOWED_OPERATORS = new Set(["gt", "gte", "lt", "lte", "eq", "ne"]);
const FIELD_RE = /^[a-z_][a-z0-9_]*$/;

function operands(node: any): [string, string | number] | null {
  if (Array.isArray(node) && node.length === 2) {
    const field = node[0];
    const value = node[1];
    if (typeof field === "string" && FIELD_RE.test(field) && (typeof value === "string" || typeof value === "number")) {
      return [field, value];
    }
  }
  return null;
}

export function parseRule(data: unknown): Rule | null {
  const criteria = (data as any)?.criteria;
  if (!criteria || typeof criteria !== "object") return null;
  if (criteria.operator !== "and" || !Array.isArray(criteria.operands)) return null;
  const filters: [string, string, string | number][] = [];
  for (const operand of criteria.operands) {
    if (!operand || typeof operand !== "object") return null;
    const operator = String(operand.operator);
    if (!ALLOWED_OPERATORS.has(operator)) return null;
    const pair = operands(operand.operands);
    if (!pair) return null;
    filters.push([pair[0], operator, pair[1]]);
  }
  if (!filters.length) return null;
  const sortField = typeof (data as any).sortField === "string" ? (data as any).sortField.trim() : "";
  const sortType = String((data as any).sortType ?? "").toUpperCase();
  if (!sortField || (sortType !== "ASC" && sortType !== "DESC")) return null;
  const quoteType = typeof (data as any).quoteType === "string" ? (data as any).quoteType.trim() : "";
  if (!quoteType) return null;
  return { quoteType, sortField, sortType, filters };
}

export function compareMembers(a: string[], b: string[], ordered: boolean): boolean {
  if (!ordered) return [...a].sort().join("|") === [...b].sort().join("|");
  return a.join("|") === b.join("|");
}
