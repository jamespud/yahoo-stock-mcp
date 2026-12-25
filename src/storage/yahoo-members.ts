import { createHash } from "node:crypto";
import type { Rule } from "../providers/yahoo-criteria.js";
import { versionPrefix, type ScreenProof } from "../services/yahoo-partitions.js";

export interface Member {
  id: string;
  symbol: string;
  market: string;
  exchange: string;
  asset: string;
  firstSeen: number;
  validUntil: number | null;
}

// Downstream requests can address a market and symbol, but cannot select
// between two listings there. Keep both IDs in the frozen evidence.
export function directorySeedRows(members: Member[], gaps: Set<string>): Member[] {
  const listings = new Map<string, string | null>();
  const key = (member: Member) => JSON.stringify([member.market, member.symbol]);
  for (const member of members) {
    const address = key(member);
    const prior = listings.get(address);
    listings.set(address, prior === undefined || prior === member.id ? member.id : null);
  }
  return members.filter((member) => {
    if (listings.get(key(member)) === member.id) return true;
    gaps.add("ambiguous-member-identity:" + member.id);
    return false;
  });
}

export interface ScreenEvidence {
  source: string;
  sourceVersion: string;
  rule: Rule | null;
  ruleEquivalent: boolean | null;
  sortEquivalent: boolean | null;
  createdAt: string;
}

// Called by the capture writer inside its lease-checked transaction.
export function saveScreenEvidence(db: any, runId: string, taskKey: string, evidence: ScreenEvidence): void {
  const { source, sourceVersion, rule, ruleEquivalent, sortEquivalent, createdAt } = evidence;
  db.prepare(
    `INSERT INTO yahoo_screen_evidence
     (run_id,task_key,source,source_version,rule_json,sort_field,sort_type,quote_type,
      rule_equivalent,sort_equivalent,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(run_id,task_key) DO UPDATE SET
       source=excluded.source,source_version=excluded.source_version,rule_json=excluded.rule_json,
       sort_field=excluded.sort_field,sort_type=excluded.sort_type,quote_type=excluded.quote_type,
       rule_equivalent=excluded.rule_equivalent,sort_equivalent=excluded.sort_equivalent,created_at=excluded.created_at`,
  ).run(
    runId,
    taskKey,
    source,
    sourceVersion,
    rule ? JSON.stringify(rule) : null,
    rule?.sortField ?? null,
    rule?.sortType ?? null,
    rule?.quoteType ?? null,
    ruleEquivalent == null ? null : Number(ruleEquivalent),
    sortEquivalent == null ? null : Number(sortEquivalent),
    createdAt,
  );
}

export function freezeMembers(db: any, runId: string, proof: ScreenProof, rows: Member[]): string {
  const scope = proof.scopeKey ?? "members";
  const preset = scope.includes(":predefined:");
  const market = /^(?:market|universe):([^:]+)/.exec(scope)?.[1]?.toUpperCase();
  const unique = new Map<string, Member>();
  const gaps = new Set(proof.gaps);
  for (const input of rows) {
    const row: Member = {
      id: input.id.trim(),
      symbol: input.symbol.trim().toUpperCase(),
      market: input.market.trim().toUpperCase(),
      exchange: input.exchange.trim().toUpperCase(),
      asset: input.asset.trim().toUpperCase(),
      firstSeen: input.firstSeen,
      validUntil: input.validUntil,
    };
    if (!row.id || !row.symbol || !row.market) throw new Error("member id, symbol and market are required");
    if (
      !Number.isSafeInteger(row.firstSeen) ||
      row.firstSeen < 0 ||
      (row.validUntil !== null && (!Number.isSafeInteger(row.validUntil) || row.validUntil <= row.firstSeen))
    ) {
      throw new Error(`invalid member validity interval: ${row.market}:${row.id}`);
    }
    if (!row.exchange || !row.asset || (!preset && (row.asset !== "EQUITY" || (market && row.market !== market)))) continue;
    const key = JSON.stringify([row.market, row.id]);
    const existing = unique.get(key);
    if (existing) {
      if (
        existing.symbol !== row.symbol ||
        existing.exchange !== row.exchange ||
        existing.asset !== row.asset ||
        existing.validUntil !== row.validUntil
      ) {
        throw new Error(`conflicting member identity: ${key}`);
      }
      gaps.add("duplicate-member");
      row.firstSeen = Math.min(existing.firstSeen, row.firstSeen);
    }
    unique.set(key, row);
  }
  const members = [...unique.values()].sort((a, b) => a.market.localeCompare(b.market) || a.id.localeCompare(b.id));
  if (!preset) directorySeedRows(members, gaps);
  if (members.length !== proof.matched) gaps.add("version-count-mismatch");
  if (proof.memberComplete && members.length !== proof.total) gaps.add("incomplete partition");
  if (
    !Number.isSafeInteger(proof.rawUnique) ||
    proof.rawUnique < 0 ||
    (proof.memberComplete && proof.rawUnique > members.length)
  )
    gaps.add("unmatched-original");
  const complete = proof.memberComplete && !gaps.size && proof.total === members.length;
  const ranked = complete && proof.rankComplete && proof.rawUnique === members.length;
  db.exec("SAVEPOINT freeze_yahoo_members");
  try {
    // Both indexes begin with version_id. Querying the earliest observation
    // once per member would rescan the entire history for each listing.
    if (members.length) {
      const prior = db.prepare(
        `SELECT market,id,symbol,exchange,asset,valid_until,MIN(first_seen) AS seen
         FROM yahoo_members WHERE id IN (SELECT value FROM json_each(?))
         GROUP BY market,id,symbol,exchange,asset,valid_until`,
      );
      const earliest = new Map<Member, number>();
      for (const record of prior.iterate(JSON.stringify(members.map((m) => m.id)))) {
        const row = unique.get(JSON.stringify([record.market, record.id]));
        if (
          !row ||
          row.symbol !== record.symbol ||
          row.exchange !== record.exchange ||
          row.asset !== record.asset ||
          (record.valid_until !== null && record.valid_until <= row.firstSeen)
        )
          continue;
        earliest.set(row, Math.min(earliest.get(row) ?? row.firstSeen, record.seen));
      }
      for (const [row, seen] of earliest) row.firstSeen = seen;
    }
    const id =
      versionPrefix(proof.round) +
      createHash("sha256").update(JSON.stringify({ runId, proof, members })).digest("hex").slice(0, 24);
    db.prepare(
      `INSERT OR IGNORE INTO yahoo_member_versions
       (id,run_id,scope_key,raw_unique,total,matched,member_complete,rank_complete,gaps_json,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      runId,
      scope,
      proof.rawUnique,
      proof.total,
      members.length,
      Number(complete),
      Number(ranked),
      JSON.stringify([...gaps]),
      new Date().toISOString(),
    );
    const insert = db.prepare(
      `INSERT OR IGNORE INTO yahoo_members
       (version_id,id,symbol,market,exchange,asset,first_seen,valid_until)
       VALUES (?,?,?,?,?,?,?,?)`,
    );
    for (const row of members) {
      insert.run(id, row.id, row.symbol, row.market, row.exchange, row.asset, row.firstSeen, row.validUntil);
    }
    db.exec("RELEASE freeze_yahoo_members");
    return id;
  } catch (error) {
    db.exec("ROLLBACK TO freeze_yahoo_members");
    db.exec("RELEASE freeze_yahoo_members");
    throw error;
  }
}
