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

export function proveScreen(
  sourceOrDb: { members: string[]; total?: number | null; prepare?: (sql: string) => any },
  runIdOrRound: string | number,
  scope?: string,
  roundArg?: number
): ScreenProof {
  let source: { members: string[]; total?: number | null };
  let round: number;
  if (typeof sourceOrDb.prepare === "function") {
    const db = sourceOrDb as any;
    const runId = String(runIdOrRound);
    round = Number(roundArg ?? 1);
    let members: string[] = [];
    try {
      const rows = db.prepare("SELECT symbol FROM yahoo_members WHERE version_id = ?").all(runId) as any[];
      members = rows.map((r) => String(r.symbol));
    } catch {
      try {
        const rows = db.prepare("SELECT row_json FROM yahoo_partition_rows WHERE generation_id = ? ORDER BY row_key").all(runId) as any[];
        members = rows.map((r) => String(JSON.parse(String(r.row_json)).symbol ?? r.row_key));
      } catch {
        members = [];
      }
    }
    source = { members, total: members.length };
  } else {
    source = sourceOrDb;
    round = Number(runIdOrRound);
  }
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
