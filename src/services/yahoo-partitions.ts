import type { Rule } from "../providers/yahoo-criteria.js";

export interface ScreenProof {
  round: number;
  rawUnique: number;
  total: number | null;
  matched: number;
  memberComplete: boolean;
  rankComplete: boolean;
  gaps: string[];
}

function withFilter(rule: Rule, filter: [string, string, string | number]): Rule {
  return { ...rule, filters: [...rule.filters, filter] };
}

export function split(rule: Rule, field: string, pivot: number): Rule[] {
  return [
    withFilter(rule, [field, "lt", pivot]),
    withFilter(rule, [field, "gte", pivot]),
  ];
}

export function proveScreen(source: { members: string[]; total?: number | null }, round: number): ScreenProof {
  const unique = [...new Set(source.members)];
  const total = source.total ?? null;
  return {
    round,
    rawUnique: unique.length,
    total,
    matched: total ?? source.members.length,
    memberComplete: total != null,
    rankComplete: false,
    gaps: total != null && unique.length < total ? ["incomplete partition"] : [],
  };
}
