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
  sourceOrDb: {
    members: string[];
    total?: number | null;
    previousMembers?: string[];
    previousTotal?: number | null;
    ordered?: boolean;
    round?: number;
    prepare?: (sql: string) => any;
  },
  runIdOrRound: string | number,
  scope?: string,
  roundArg?: number
): ScreenProof {
  let source: {
    members: string[];
    total?: number | null;
    previousMembers?: string[];
    previousTotal?: number | null;
    ordered?: boolean;
    round?: number;
  };
  let round: number;
  if (typeof sourceOrDb.prepare === "function") {
    const db = sourceOrDb as any;
    const runId = String(runIdOrRound);
    round = Number(roundArg ?? 1);
    let members: string[] = [];
    let total: number | null = null;
    try {
      const version = db.prepare("SELECT id,total FROM yahoo_member_versions WHERE run_id = ? ORDER BY created_at DESC LIMIT 1").get(runId) as any;
      if (version) {
        total = version.total == null ? null : Number(version.total);
        const rows = db.prepare("SELECT symbol FROM yahoo_members WHERE version_id = ?").all(version.id) as any[];
        members = rows.map((r) => String(r.symbol));
      }
    } catch {
      // Fall through to a published partition when member tables are absent.
    }
    if (!members.length) {
      try {
        const rows = db.prepare("SELECT row_json FROM yahoo_partition_rows WHERE generation_id = ? AND dataset = 'members' ORDER BY row_key").all(runId) as any[];
        members = rows.map((r) => String(JSON.parse(String(r.row_json)).symbol ?? r.row_key));
        if (total == null) total = members.length;
      } catch {
        members = [];
      }
    }
    source = { members, total };
  } else {
    source = sourceOrDb;
    round = Number(source.round ?? runIdOrRound);
  }
  const unique = [...new Set(source.members)];
  const total = source.total ?? null;
  const gaps: string[] = [];
  let memberComplete = total != null && unique.length <= total;
  if (source.previousMembers?.length) {
    const current = new Set(unique);
    if (source.previousMembers.some((member) => !current.has(member))) {
      memberComplete = false;
      gaps.push("member-moved-or-missing");
    }
  }
  let rankComplete = total != null && unique.length >= total && source.ordered !== false;
  if (source.previousTotal != null && total != null && source.previousTotal !== total) {
    rankComplete = false;
    round = Math.max(round, 2);
    gaps.push("total-drift");
  }
  if (total != null && unique.length < total) gaps.push("incomplete partition");
  if (source.ordered === false) gaps.push("order-unverified");
  return {
    round,
    rawUnique: unique.length,
    total,
    matched: total ?? source.members.length,
    memberComplete,
    rankComplete,
    gaps: [...new Set(gaps)],
  };
}
