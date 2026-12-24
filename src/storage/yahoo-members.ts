import { createHash } from "node:crypto";
import { withSqliteTransaction } from "./sqlite.js";
import type { ScreenProof } from "../services/yahoo-partitions.js";

export interface Member {
  id: string;
  symbol: string;
  market: string;
  exchange: string;
  asset: string;
  firstSeen: number;
  validUntil: number | null;
}

export function freezeMembers(db: any, runId: string, proof: ScreenProof, rows: Member[]): string {
  const normalized = rows.map((row) => {
    if (row.validUntil !== null && row.validUntil <= row.firstSeen) {
      throw new Error(`invalid member validity interval: ${row.market}:${row.id}`);
    }
    return {
      ...row,
      id: row.id.trim(),
      symbol: row.symbol.trim().toUpperCase(),
      market: row.market.trim().toUpperCase(),
      exchange: row.exchange.trim().toUpperCase(),
      asset: row.asset.trim().toUpperCase() || "EQUITY",
    };
  }).sort((a, b) => a.market.localeCompare(b.market) || a.id.localeCompare(b.id) || a.symbol.localeCompare(b.symbol));
  const unique = new Map<string, Member>();
  for (const row of normalized) {
    if (!row.id || !row.symbol || !row.market) throw new Error("member id, symbol and market are required");
    const key = `${row.market}:${row.id}`;
    const existing = unique.get(key);
    if (existing && (existing.symbol !== row.symbol || existing.asset !== row.asset)) {
      throw new Error(`conflicting member identity: ${key}`);
    }
    unique.set(key, row);
  }
  const members = [...unique.values()];
  const id = "members-" + createHash("sha256").update(JSON.stringify({
    runId, proof, members,
  })).digest("hex").slice(0, 24);
  withSqliteTransaction(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO yahoo_member_versions
       (id,run_id,scope_key,raw_unique,total,matched,member_complete,rank_complete,gaps_json,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id, runId, "members", proof.rawUnique, proof.total, proof.matched,
      proof.memberComplete ? 1 : 0, proof.rankComplete ? 1 : 0, JSON.stringify(proof.gaps), new Date().toISOString()
    );
    const insert = db.prepare(
      `INSERT OR IGNORE INTO yahoo_members
       (version_id,id,symbol,market,exchange,asset,first_seen,valid_until)
       VALUES (?,?,?,?,?,?,?,?)`
    );
    for (const row of members) {
      insert.run(id, row.id, row.symbol, row.market, row.exchange, row.asset, row.firstSeen, row.validUntil);
    }
  });
  return id;
}
