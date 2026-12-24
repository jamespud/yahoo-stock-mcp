import { randomUUID } from "node:crypto";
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
  const id = "members-" + randomUUID();
  withSqliteTransaction(db, () => {
    db.prepare(
      `INSERT INTO yahoo_member_versions
       (id,run_id,scope_key,raw_unique,total,matched,member_complete,rank_complete,gaps_json,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id, runId, "members", proof.rawUnique, proof.total, proof.matched,
      proof.memberComplete ? 1 : 0, proof.rankComplete ? 1 : 0, JSON.stringify(proof.gaps), new Date().toISOString()
    );
    const insert = db.prepare(
      `INSERT INTO yahoo_members
       (version_id,id,symbol,market,exchange,asset,first_seen,valid_until)
       VALUES (?,?,?,?,?,?,?,?)`
    );
    for (const row of rows) {
      insert.run(id, row.id, row.symbol.toUpperCase(), row.market.toUpperCase(), row.exchange.toUpperCase(), row.asset.toUpperCase(), row.firstSeen, row.validUntil);
    }
  });
  return id;
}
